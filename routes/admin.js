const express = require('express');
const { supabase } = require('../lib/clients');
const { requireAdmin, generateLicenseKey, monthUsed } = require('../lib/auth');

const router = express.Router();

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

// Creates a new paid license. Body: {"months_valid": 12, "monthly_limit": 3000}.
// monthly_limit: omitted = PAID_MONTHLY_LIMIT from .env, null = unlimited.
router.post('/api/v1/generate-license', requireAdmin, async (req, res) => {
    try {
        const expiresAt = new Date();
        expiresAt.setMonth(expiresAt.getMonth() + (parseInt(req.body.months_valid, 10) || 12));

        let monthlyLimit = Number(process.env.PAID_MONTHLY_LIMIT || 3000);
        if ('monthly_limit' in req.body) {
            monthlyLimit = req.body.monthly_limit === null ? null : parseInt(req.body.monthly_limit, 10);
            if (monthlyLimit !== null && !(monthlyLimit > 0)) return res.status(400).json({ error: 'monthly_limit must be a positive number or null' });
        }

        const licenseKey = generateLicenseKey();
        const { error } = await supabase.from('licenses').insert({
            license_key: licenseKey,
            status: 'active',
            expires_at: expiresAt.toISOString(),
            monthly_limit: monthlyLimit,
        });

        if (error) {
            console.error('Supabase error:', error.message);
            return res.status(500).json({ error: 'Could not save the key to the database' });
        }

        res.json({ success: true, license_key: licenseKey, expires_at: expiresAt, monthly_limit: monthlyLimit, message: 'License created' });
    } catch (err) {
        console.error('Server error:', err.message);
        res.status(500).json({ error: 'Server error' });
    }
});

router.get('/admin/licenses', requireAdmin, async (req, res) => {
    try {
        const { data: licenses, error } = await supabase
            .from('licenses')
            .select('*')
            .order('created_at', { ascending: false });

        if (error) throw error;

        const rows = licenses.map((lic) => {
            const plan = lic.message_limit !== null
                ? `trial ${lic.messages_used}/${lic.message_limit}`
                : `paid ${monthUsed(lic)}/${lic.monthly_limit ?? '∞'} this month`;
            const store = lic.store_id
                ? `<b>${escapeHtml(lic.store_id)}</b> <button class="btn-reset" data-reset="${escapeHtml(lic.id)}">Reset</button>`
                : '<span class="empty">Free</span>';
            return `
            <tr>
                <td><code>${escapeHtml(lic.license_key)}</code></td>
                <td><span class="status ${escapeHtml(lic.status)}">${escapeHtml(lic.status)}</span></td>
                <td>${escapeHtml(plan)}</td>
                <td>${store}</td>
                <td>${escapeHtml(new Date(lic.expires_at).toLocaleDateString())}</td>
                <td><button data-copy="${escapeHtml(lic.license_key)}">Copy</button></td>
            </tr>`;
        }).join('');

        res.send(`<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <title>ASA License Admin</title>
    <style>
        body { font-family: sans-serif; background: #f4f7f6; padding: 40px; color: #333; }
        .container { max-width: 1100px; margin: 0 auto; background: #fff; padding: 20px; border-radius: 12px; box-shadow: 0 4px 20px rgba(0,0,0,0.1); }
        h1 { border-bottom: 2px solid #eee; padding-bottom: 10px; }
        table { width: 100%; border-collapse: collapse; margin-top: 20px; }
        th, td { text-align: left; padding: 12px; border-bottom: 1px solid #eee; }
        th { background: #f8f9fa; }
        code { background: #f0f0f0; padding: 4px 8px; border-radius: 4px; font-size: 0.9em; }
        .status { padding: 4px 8px; border-radius: 12px; font-size: 0.8em; font-weight: bold; text-transform: uppercase; }
        .active { background: #e6fffa; color: #2c7a7b; }
        .expired, .replaced { background: #fff5f5; color: #c53030; }
        .empty { color: #ccc; font-style: italic; }
        button { cursor: pointer; background: #2563eb; color: #fff; border: none; padding: 5px 10px; border-radius: 4px; }
        button:hover { background: #1d4ed8; }
        .btn-reset { background: #fef2f2; color: #991b1b; border: 1px solid #fecaca; font-size: 11px; margin-left: 10px; padding: 2px 6px; }
        .btn-reset:hover { background: #fee2e2; }
    </style>
</head>
<body>
    <div class="container">
        <h1>🔑 ASA License Manager</h1>
        <table>
            <thead>
                <tr><th>Key</th><th>Status</th><th>Plan</th><th>Domain (Store ID)</th><th>Valid until</th><th>Actions</th></tr>
            </thead>
            <tbody>${rows}</tbody>
        </table>
    </div>
    <script>
        document.addEventListener('click', async (e) => {
            const copy = e.target.closest('[data-copy]');
            if (copy) {
                await navigator.clipboard.writeText(copy.dataset.copy);
                alert('Key copied!');
                return;
            }
            const reset = e.target.closest('[data-reset]');
            if (reset && confirm('Unbind this license from its domain?')) {
                const res = await fetch('/admin/licenses/' + encodeURIComponent(reset.dataset.reset) + '/reset-store', {
                    method: 'POST',
                    headers: { 'X-Requested-With': 'fetch' },
                });
                if (res.ok) location.reload(); else alert('Reset failed');
            }
        });
    </script>
</body>
</html>`);
    } catch (err) {
        console.error('Admin page error:', err.message);
        res.status(500).send('Database error');
    }
});

// Unbinds a license from its domain. The custom header forces a CORS preflight, so other sites cannot trigger it.
router.post('/admin/licenses/:id/reset-store', requireAdmin, async (req, res) => {
    if (req.get('X-Requested-With') !== 'fetch') return res.status(400).json({ error: 'Bad request' });

    try {
        const { error } = await supabase.from('licenses').update({ store_id: null }).eq('id', req.params.id);
        if (error) throw error;
        res.json({ success: true, message: 'Domain binding has been reset' });
    } catch (err) {
        console.error('Reset error:', err.message);
        res.status(500).json({ error: 'Server error' });
    }
});

module.exports = router;
