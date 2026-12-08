require('dotenv').config();
const express = require('express');
const cors = require('cors');

const app = express();

// Set TRUST_PROXY=1 behind a load balancer / reverse proxy so rate limits see the real client IP.
if (process.env.TRUST_PROXY) app.set('trust proxy', Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY);

// Request bodies are not logged: they contain license keys and customer data.
app.use((req, res, next) => {
    if (req.path !== "/health") console.log(`[${new Date().toISOString()}] ${req.method} ${req.path}`);
    next();
});

// Open CORS is fine: every browser-facing endpoint needs a signed chat token, and admin endpoints never allow credentials cross-origin.
app.use(cors());
// Keep the raw body: plugin requests are signed over the exact bytes.
app.use(express.json({ limit: '1mb', verify: (req, res, buf) => { req.rawBody = buf.toString(); } }));

app.get('/', (req, res) => res.send('AI Sales Agent Server is live!'));
// Render health check (Settings → Health Check Path: /health).
app.get('/health', (req, res) => res.json({ ok: true }));

app.use(require('./routes/sync'));
app.use(require('./routes/chat'));
app.use(require('./routes/licenses'));
app.use(require('./routes/admin'));

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => console.log(`🚀 Server ready on http://localhost:${PORT}`));

// Render sends SIGTERM on every deploy: finish requests in flight (a chat reply can take seconds) before exiting.
process.on('SIGTERM', () => {
    console.log('SIGTERM received, closing server');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 25_000).unref();
});
