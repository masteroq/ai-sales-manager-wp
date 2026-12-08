const crypto = require('crypto');
const { supabase } = require('./clients');

const MAX_CLOCK_SKEW_SEC = 300;

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest('hex');

function safeEqual(a, b) {
    const ba = Buffer.from(String(a));
    const bb = Buffer.from(String(b));
    return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// Normalizes "https://Shop.com/" to "shop.com".
const cleanStoreId = (value) => String(value || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[/:].*$/, '');

// Only real host names (no IPs, no "localhost"), because the server calls the store back by this name.
// shortcut: does not stop DNS that points at private IPs; resolve and check the IP before calling out if that matters.
const isValidStoreId = (storeId) => /^(?=.{4,253}$)([a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(storeId);

const generateLicenseKey = (length = 40) => {
    const charset = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const bytes = crypto.randomBytes(length);
    let key = '';
    for (let i = 0; i < length; i++) key += charset[bytes[i] % charset.length];
    return `ASA-${key}`;
};

async function findActiveLicense(storeId) {
    if (!storeId) return null;
    const { data, error } = await supabase
        .from('licenses')
        .select('*')
        .eq('store_id', storeId)
        .eq('status', 'active')
        .maybeSingle();
    if (error || !data || new Date(data.expires_at) <= new Date()) return null;
    return data;
}

// Messages used this calendar month (UTC). The counter in the row is stale until the first message of a new month.
function monthUsed(license) {
    const monthStart = new Date().toISOString().slice(0, 7) + '-01';
    return license.month_start === monthStart ? license.month_used : 0;
}

const unauthorized = (res) => res.status(401).json({ error: 'Unauthorized' });

// Plugin -> server calls. Signature: HMAC-SHA256(license_key, "<timestamp>.<raw body>").
async function requireSignedStore(req, res, next) {
    const storeId = cleanStoreId(req.get('X-ASA-Store'));
    const timestamp = Number(req.get('X-ASA-Timestamp'));
    const signature = req.get('X-ASA-Signature') || '';

    if (!storeId || !timestamp || Math.abs(Date.now() / 1000 - timestamp) > MAX_CLOCK_SKEW_SEC) {
        return unauthorized(res);
    }

    const license = await findActiveLicense(storeId);
    if (!license || !safeEqual(signature, hmac(license.license_key, `${timestamp}.${req.rawBody || ''}`))) {
        return unauthorized(res);
    }

    req.license = license;
    next();
}

// Browser -> server chat calls. WordPress issues "<base64url {s: store, e: expiry}>.<HMAC(license_key, 'chat:' + payload)>".
async function requireChatToken(req, res, next) {
    const header = req.get('Authorization') || '';
    const [payload, signature] = header.replace(/^Bearer\s+/i, '').split('.');

    let claims = null;
    try {
        claims = JSON.parse(Buffer.from(payload || '', 'base64url').toString());
    } catch {
        claims = null;
    }
    if (!claims || !claims.s || !(Number(claims.e) > Date.now() / 1000)) return unauthorized(res);

    const license = await findActiveLicense(cleanStoreId(claims.s));
    if (!license || !safeEqual(signature || '', hmac(license.license_key, `chat:${payload}`))) {
        return unauthorized(res);
    }

    req.license = license;
    next();
}

// Admin endpoints: "Authorization: Bearer <secret>" for scripts, HTTP Basic (any user name) for the browser page.
function requireAdmin(req, res, next) {
    const expected = process.env.SUPER_SECRET_ADMIN_PASSWORD;
    const header = req.get('Authorization') || '';
    let secret = '';

    if (header.startsWith('Bearer ')) {
        secret = header.slice(7);
    } else if (header.startsWith('Basic ')) {
        const decoded = Buffer.from(header.slice(6), 'base64').toString();
        secret = decoded.slice(decoded.indexOf(':') + 1);
    }

    if (!expected || !safeEqual(secret, expected)) {
        res.set('WWW-Authenticate', 'Basic realm="ASA admin"');
        return res.status(401).send('Unauthorized');
    }
    next();
}

// shortcut: in-memory per-IP limiter, per instance and reset on restart; move to Redis/Postgres when running several instances.
function rateLimit({ windowMs, max }) {
    const hits = new Map();
    setInterval(() => {
        const now = Date.now();
        for (const [ip, entry] of hits) if (entry.reset < now) hits.delete(ip);
    }, windowMs).unref();

    return (req, res, next) => {
        const now = Date.now();
        const entry = hits.get(req.ip);
        if (!entry || entry.reset < now) {
            hits.set(req.ip, { count: 1, reset: now + windowMs });
            return next();
        }
        if (++entry.count > max) return res.status(429).json({ error: 'Too many requests' });
        next();
    };
}

module.exports = {
    hmac,
    cleanStoreId,
    isValidStoreId,
    generateLicenseKey,
    findActiveLicense,
    monthUsed,
    requireSignedStore,
    requireChatToken,
    requireAdmin,
    rateLimit,
};
