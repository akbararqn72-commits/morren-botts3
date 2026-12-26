require('dotenv').config();
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const path = require('path');

const botManager = require('./src/bot');
const registry = require('./src/registry');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

app.use(cors());
app.use(express.json());

// Auth middleware opsional untuk API jika ADMIN_PASSWORD diset di Railway
function checkAuth(req, res, next) {
  if (!ADMIN_PASSWORD) return next();
  const token = req.headers['x-admin-password'] || req.query.password || req.body?.password;
  if (token === ADMIN_PASSWORD) return next();
  return res.status(401).json({ ok: false, error: 'Password admin salah atau belum diisi.' });
}

app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (_req, res) => {
  res.json({ ok: true, bot: botManager.config.botName, status: botManager.status });
});

app.get('/api/auth-required', (_req, res) => {
  res.json({ required: Boolean(ADMIN_PASSWORD) });
});

app.get('/api/state', checkAuth, (_req, res) => {
  res.json({ ok: true, state: botManager.getState() });
});

app.get('/api/commands', checkAuth, (req, res) => {
  const q = String(req.query.q || '').trim();
  const list = q ? registry.search(q) : registry.getAll();
  res.json({
    ok: true,
    total: list.length,
    commands: list.map((c) => ({ name: c.name, category: c.category, desc: c.desc, tier: c.tier || 'free' })),
  });
});

app.post('/api/bot/start', checkAuth, async (req, res) => {
  const { mode = 'qr', phoneNumber = '' } = req.body || {};
  botManager.start({ mode, phoneNumber });
  res.json({ ok: true, message: `Bot mulai dalam mode ${mode}` });
});

app.post('/api/bot/stop', checkAuth, async (_req, res) => {
  await botManager.stop();
  res.json({ ok: true, message: 'Bot dihentikan' });
});

app.post('/api/bot/restart', checkAuth, async (_req, res) => {
  await botManager.restart();
  res.json({ ok: true, message: 'Bot sedang direstart' });
});

app.post('/api/bot/logout', checkAuth, async (_req, res) => {
  await botManager.logout();
  res.json({ ok: true, message: 'Sesi WhatsApp dihapus' });
});


app.post('/api/unlock', (req, res) => {
  const key = String(req.body?.key || '').trim();
  const cfg = botManager.config;
  if (key === (cfg.ownerKey || 'Morrenbot-owner-key')) {
    return res.json({ ok: true, tier: 'owner', label: 'Owner (Semua Fitur Terbuka)', price: cfg.ownerPrice || 'Rp 70.000' });
  }
  if (key === (cfg.premiumKey || 'Morrenbot-premium-key')) {
    return res.json({ ok: true, tier: 'premium', label: 'Premium', price: cfg.premiumPrice || 'Rp 30.000' });
  }
  return res.status(400).json({ ok: false, error: 'Key tidak valid. Hubungi owner untuk membeli.' });
});

app.post('/api/config', checkAuth, (req, res) => {
  const allowed = ['botName', 'prefix', 'ownerNumber', 'ownerName', 'mode', 'maintenance', 'autoRead', 'packName', 'authorName'];
  const partial = {};
  for (const key of allowed) {
    if (req.body && key in req.body) partial[key] = req.body[key];
  }
  const updated = botManager.updateConfig(partial);
  res.json({ ok: true, config: updated });
});

// Socket.IO realtime updates ke Web Dashboard
io.on('connection', (socket) => {
  if (ADMIN_PASSWORD) {
    const authPass = socket.handshake.auth?.password;
    if (authPass !== ADMIN_PASSWORD) {
      socket.emit('auth_error', 'Password salah');
      socket.disconnect(true);
      return;
    }
  }
  socket.emit('state', botManager.getState());
});

botManager.on('state', (state) => io.emit('state', state));
botManager.on('log', (entry) => io.emit('log', entry));

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n========================================`);
  console.log(`🚀 ${botManager.config.botName} Web Panel Aktif!`);
  console.log(`🌐 URL Lokal  : http://localhost:${PORT}`);
  console.log(`📦 Total Fitur: ${registry.getAll().length} perintah aktif`);
  console.log(`========================================\n`);

  if (botManager.config.autoStart) {
    botManager.start({ mode: 'qr' });
  }
});
