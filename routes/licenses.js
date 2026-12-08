const express = require('express');
const { supabase } = require('../lib/clients');
const { cleanStoreId, isValidStoreId, generateLicenseKey, rateLimit, monthUsed } = require('../lib/auth');

const router = express.Router();

const TRIAL_MESSAGE_LIMIT = Number(process.env.TRIAL_MESSAGE_LIMIT || 10);
const DAY_MS = 24 * 60 * 60 * 1000;

const licenseLimiter = rateLimit({ windowMs: 60_000, max: 10 });
const usageOf = (license) => ({
    messages_used: license.messages_used,
    message_limit: license.message_limit,
    month_used: monthUsed(license),
    monthly_limit: license.monthly_limit ?? null,
});

router.post('/api/v1/verify-license', licenseLimiter, async (req, res) => {
    try {
        const licenseKey = String(req.body.license_key || '').trim();
        const storeId = cleanStoreId(req.body.store_id);

        if (!licenseKey) return res.json({ status: 'invalid', message: 'License key is empty' });
        if (!isValidStoreId(storeId)) return res.json({ status: 'invalid', message: 'Invalid site domain' });

        const { data: license, error } = await supabase
            .from('licenses')
            .select('*')
            .eq('license_key', licenseKey)
            .maybeSingle();

        if (error || !license) return res.json({ status: 'invalid', message: 'License not found' });

        const daysLeft = Math.ceil((new Date(license.expires_at) - new Date()) / DAY_MS);
        if (daysLeft <= 0 || license.status !== 'active') {
            return res.json({ status: 'expired', message: 'License has expired' });
        }

        if (license.store_id && license.store_id !== storeId) {
            return res.json({ status: 'invalid', message: 'This license is already bound to another domain' });
        }

        if (!license.store_id) {
            // Expired licenses must not keep the domain busy.
            await supabase.from('licenses')
                .update({ status: 'expired' })
                .eq('store_id', storeId)
                .eq('status', 'active')
                .lt('expires_at', new Date().toISOString());

            // A paid license replaces the site's trial. The trial row keeps its store_id so the site cannot get a second trial.
            await supabase.from('licenses')
                .update({ status: 'replaced' })
                .eq('store_id', storeId)
                .eq('status', 'active')
                .not('message_limit', 'is', null);

            const { error: bindError } = await supabase.from('licenses')
                .update({ store_id: storeId })
                .eq('id', license.id)
                .is('store_id', null);
            // 23505 = unique violation: the domain already has another active license.
            if (bindError && bindError.code === '23505') {
                return res.json({ status: 'invalid', message: 'This domain already has an active license' });
            }
            if (bindError) throw bindError;
        }

        if (license.message_limit !== null) {
            return res.json({ status: 'trial', message: 'Free trial', expires_at: license.expires_at, ...usageOf(license) });
        }

        if (daysLeft <= 3) {
            return res.json({
                status: 'warning',
                days_left: daysLeft,
                message: `License expires in ${daysLeft} day(s)`,
                expires_at: license.expires_at,
                ...usageOf(license),
            });
        }

        res.json({ status: 'valid', message: 'License is active', expires_at: license.expires_at, ...usageOf(license) });
    } catch (err) {
        console.error('License check error:', err.message);
        res.status(500).json({ error: 'Server error during license check' });
    }
});

// One free trial per domain. The plugin calls this once when it has no key yet.
// shortcut: anyone can claim a trial for a domain they do not own; verify ownership with a callback to the site if that becomes a problem.
router.post('/api/v1/register-trial', rateLimit({ windowMs: 60 * 60_000, max: 5 }), async (req, res) => {
    try {
        const storeId = cleanStoreId(req.body.store_id);
        if (!isValidStoreId(storeId)) return res.status(400).json({ status: 'invalid', message: 'Invalid site domain' });

        const { data: existing } = await supabase.from('licenses').select('id').eq('store_id', storeId).limit(1);
        if (existing && existing.length > 0) {
            return res.status(409).json({ status: 'exists', message: 'This domain already used its trial or has a license' });
        }

        const expiresAt = new Date(Date.now() + 365 * DAY_MS).toISOString();
        const { data: license, error } = await supabase.from('licenses').insert({
            license_key: generateLicenseKey(),
            status: 'active',
            store_id: storeId,
            expires_at: expiresAt,
            message_limit: TRIAL_MESSAGE_LIMIT,
        }).select().single();

        if (error) throw error;
        res.json({ status: 'trial', license_key: license.license_key, expires_at: expiresAt, ...usageOf(license) });
    } catch (err) {
        console.error('Trial registration error:', err.message);
        res.status(500).json({ error: 'Server error during trial registration' });
    }
});

// Unbinds a paid license from its domain so it can be used on another site.
router.post('/api/v1/deactivate-license', licenseLimiter, async (req, res) => {
    try {
        const licenseKey = String(req.body.license_key || '').trim();
        const storeId = cleanStoreId(req.body.store_id);

        const { data: license, error } = await supabase
            .from('licenses')
            .select('*')
            .eq('license_key', licenseKey)
            .eq('store_id', storeId)
            .maybeSingle();

        if (error || !license || !licenseKey) {
            return res.json({ status: 'error', message: 'License not found or not bound to this site' });
        }
        if (license.message_limit !== null) {
            return res.json({ status: 'error', message: 'A trial license cannot be deactivated' });
        }

        const { error: updateError } = await supabase.from('licenses').update({ store_id: null }).eq('id', license.id);
        if (updateError) throw updateError;

        res.json({ status: 'success', message: 'License has been unbound from the domain' });
    } catch (err) {
        console.error('Deactivation error:', err.message);
        res.status(500).json({ error: 'Server error during deactivation' });
    }
});

module.exports = router;
