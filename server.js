'use strict';

const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const { Pool } = require('pg');
const { isLandWorld } = require('./public/land-data.js');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: true },
  maxHttpBufferSize: 1e5,
  pingInterval: 25000,
  pingTimeout: 20000
});

const PORT = Number(process.env.PORT || 3000);
const WORLD_SIZE = 65536;
const CHUNK_SIZE = 64;
const ENERGY_MAX = 1000;
const ENERGY_COST = 0.5;
const ENERGY_REGEN_PER_SECOND = 1;
const CHAT_COOLDOWN_MS = 1200;
const MAX_CHAT_LENGTH = 180;
const MAX_CHAT_HISTORY = 150;
const MAX_OVERVIEW_PIXELS = 12000;
const DATA_DIR = path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const ACCOUNTS_FILE = path.join(DATA_DIR, 'accounts.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const REPORTS_FILE = path.join(DATA_DIR, 'reports.json');
const CHAT_FILE = path.join(DATA_DIR, 'chat.json');
const USE_DATABASE = Boolean(process.env.DATABASE_URL);

fs.mkdirSync(DATA_DIR, { recursive: true });

let dbPool = null;
let dbReady = !USE_DATABASE;
let dbLoaded = false;
let storageLastError = '';
let writeQueue = Promise.resolve();
let mutationQueue = Promise.resolve();
function withMutation(work) {
  const task = mutationQueue.then(work, work);
  mutationQueue = task.catch(() => {});
  return task;
}
let state = readJson(STATE_FILE, { pixels: {}, stats: {}, history: {} });
let pixels = state.pixels || {};
let stats = state.stats || {};
let history = state.history || {};
let accounts = readJson(ACCOUNTS_FILE, {});
let sessions = readJson(SESSIONS_FILE, {});
let reports = readJson(REPORTS_FILE, []);
let chatMessages = readJson(CHAT_FILE, []);
let totalPixels = Object.keys(pixels).length;
const chunks = new Map();
const onlineAccounts = new Map();

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('[storage] Read error:', path.basename(file), error.message);
    return fallback;
  }
}

function atomicLocalWrite(key, json) {
  const file = path.join(DATA_DIR, key);
  const temp = file + '.tmp';
  fs.writeFileSync(temp, json, 'utf8');
  fs.renameSync(temp, file);
}

function writeDocuments(documents) {
  const serialized = Object.entries(documents).map(([key, value]) => [key, JSON.stringify(value)]);
  if (!USE_DATABASE) {
    for (const [key, json] of serialized) atomicLocalWrite(key, json);
    return Promise.resolve();
  }
  if (!dbReady || !dbPool) return Promise.reject(new Error('Veritabanı bağlantısı hazır değil.'));

  const operation = writeQueue.then(async () => {
    if (!dbReady || !dbPool) throw new Error('Veritabanı bağlantısı hazır değil.');
    const client = await dbPool.connect();
    try {
      await client.query('BEGIN');
      for (const [key, json] of serialized) {
        await client.query(
          `INSERT INTO pixel_world_store (key, value, updated_at)
           VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
          [key, json]
        );
      }
      await client.query('COMMIT');
      for (const [key, json] of serialized) {
        try { atomicLocalWrite(key, json); } catch (error) { console.warn('[storage] local cache write:', error.message); }
      }
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      dbReady = false;
      storageLastError = error.message;
      throw error;
    } finally {
      client.release();
    }
  });
  writeQueue = operation.catch(() => {});
  return operation;
}

function applyStoredDocuments(stored) {
  state = stored['state.json'] || state;
  pixels = state.pixels || {};
  stats = state.stats || {};
  history = state.history || {};
  accounts = stored['accounts.json'] || accounts;
  sessions = stored['sessions.json'] || sessions;
  reports = stored['reports.json'] || reports;
  chatMessages = stored['chat.json'] || chatMessages;
  totalPixels = Object.keys(pixels).length;
  rebuildChunks();
}

function stateDocument() {
  return { pixels, stats, history };
}

function chunkKey(cx, cy) { return `${cx}:${cy}`; }
function rebuildChunks() {
  chunks.clear();
  for (const pixel of Object.values(pixels)) {
    if (pixel && Number.isFinite(pixel.x) && Number.isFinite(pixel.y)) indexPixel(pixel);
  }
}
function indexPixel(pixel) {
  const key = chunkKey(Math.floor(pixel.x / CHUNK_SIZE), Math.floor(pixel.y / CHUNK_SIZE));
  if (!chunks.has(key)) chunks.set(key, []);
  chunks.get(key).push(pixel);
}
function updateChunkPixel(x, y, pixel) {
  const key = chunkKey(Math.floor(x / CHUNK_SIZE), Math.floor(y / CHUNK_SIZE));
  let bucket = chunks.get(key);
  if (!bucket) {
    if (pixel) indexPixel(pixel);
    return;
  }
  const index = bucket.findIndex(item => item.x === x && item.y === y);
  if (pixel) {
    if (index >= 0) bucket[index] = pixel;
    else bucket.push(pixel);
  } else if (index >= 0) {
    bucket.splice(index, 1);
    if (!bucket.length) chunks.delete(key);
  }
}
rebuildChunks();

function hashToken(token) { return crypto.createHash('sha256').update(token).digest('hex'); }
function makeToken() { return crypto.randomBytes(32).toString('hex'); }
function validUsername(name) { return /^[a-zA-Z0-9_]{3,18}$/.test(name); }
function hashPassword(password, salt) { return crypto.scryptSync(password, salt, 64).toString('hex'); }
function isAdmin(account) {
  const adminName = String(process.env.ADMIN_USERNAME || '').trim().toLowerCase();
  return Boolean(adminName && account && account.usernameLower === adminName);
}
function currentEnergy(account, now = Date.now()) {
  const stored = Math.max(0, Math.min(ENERGY_MAX, Number(account.energy ?? ENERGY_MAX)));
  const updated = Number(account.energyUpdatedAt || now);
  return Math.min(ENERGY_MAX, stored + Math.max(0, now - updated) / 1000 * ENERGY_REGEN_PER_SECOND);
}
function publicAccount(account) {
  return {
    id: account.id,
    username: account.username,
    pixelsPlaced: Number(account.pixelsPlaced || 0),
    level: Math.floor(Number(account.pixelsPlaced || 0) / 100) + 1,
    avatar: account.avatar || null,
    banner: account.banner || null,
    bio: account.bio || '',
    nickname: account.nickname || account.username,
    energy: currentEnergy(account),
    energyUpdatedAt: Number(account.energyUpdatedAt || Date.now()),
    role: isAdmin(account) ? 'admin' : (account.role || 'player')
  };
}
function accountFromToken(token) {
  if (!token || typeof token !== 'string') return null;
  const session = sessions[hashToken(token)];
  return session ? accounts[session.accountId] || null : null;
}
function makeAccount(username, password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return {
    id: crypto.randomUUID(),
    username,
    usernameLower: username.toLowerCase(),
    salt,
    passwordHash: hashPassword(password, salt),
    createdAt: Date.now(),
    pixelsPlaced: 0,
    role: 'player',
    avatar: null,
    banner: null,
    bio: '',
    nickname: username,
    energy: ENERGY_MAX,
    energyUpdatedAt: Date.now()
  };
}
function makeSession(account) {
  const token = makeToken();
  return { token, key: hashToken(token), value: { accountId: account.id, createdAt: Date.now() } };
}

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '700kb', strict: true }));
app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  setHeaders(response, filePath) {
    if (filePath.endsWith('.html')) response.setHeader('Cache-Control', 'no-cache');
    else response.setHeader('Cache-Control', 'public, max-age=300');
  }
}));

function storageGate(req, res, next) {
  if (USE_DATABASE && !dbReady) {
    return res.status(503).json({
      ok: false,
      code: 'DATABASE_CONNECTING',
      error: 'Veritabanına bağlanılıyor. Birkaç saniye sonra tekrar dene.'
    });
  }
  next();
}
app.use('/api', storageGate);

const authAttempts = new Map();
function authRateLimit(req, res, next) {
  const ip = String(req.ip || req.socket.remoteAddress || 'unknown');
  const now = Date.now();
  const entry = authAttempts.get(ip) || { count: 0, resetAt: now + 10 * 60 * 1000 };
  if (now > entry.resetAt) { entry.count = 0; entry.resetAt = now + 10 * 60 * 1000; }
  entry.count++;
  authAttempts.set(ip, entry);
  if (entry.count > 30) return res.status(429).json({ ok: false, error: 'Çok fazla deneme yapıldı. Biraz sonra tekrar dene.' });
  next();
}
function requireAccount(req, res, next) {
  const header = String(req.headers.authorization || '');
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const account = accountFromToken(token);
  if (!account) return res.status(401).json({ ok: false, error: 'Oturum bulunamadı. Yeniden giriş yap.' });
  req.account = account;
  req.tokenHash = hashToken(token);
  next();
}
function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

app.get('/health', (_req, res) => {
  res.status(200).json({
    ok: true,
    service: 'PixelBaykal',
    storage: USE_DATABASE ? (dbReady ? 'postgres-ready' : 'postgres-connecting') : 'local-file',
    persistentAccounts: USE_DATABASE,
    onlinePlayers: io.engine.clientsCount,
    totalPixels,
    ...(storageLastError ? { storageNote: 'Veritabanı geçici olarak yeniden bağlanıyor.' } : {})
  });
});

app.post('/api/register', authRateLimit, asyncRoute((req, res) => withMutation(async () => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  if (!validUsername(username)) return res.status(400).json({ ok: false, error: 'Kullanıcı adı 3-18 karakter olmalı; yalnızca harf, rakam ve _ kullanılabilir.' });
  if (password.length < 8 || password.length > 72) return res.status(400).json({ ok: false, error: 'Şifre 8-72 karakter arasında olmalı.' });
  if (Object.values(accounts).some(account => account.usernameLower === username.toLowerCase())) {
    return res.status(409).json({ ok: false, error: 'Bu kullanıcı adı zaten alınmış.' });
  }

  const account = makeAccount(username, password);
  const session = makeSession(account);
  const nextAccounts = { ...accounts, [account.id]: account };
  const nextSessions = { ...sessions, [session.key]: session.value };
  await writeDocuments({ 'accounts.json': nextAccounts, 'sessions.json': nextSessions });
  accounts = nextAccounts;
  sessions = nextSessions;
  return res.status(201).json({ ok: true, token: session.token, account: publicAccount(account) });
})));

app.post('/api/login', authRateLimit, asyncRoute((req, res) => withMutation(async () => {
  const username = String(req.body?.username || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const account = Object.values(accounts).find(item => item.usernameLower === username);
  if (!account || !account.salt || !account.passwordHash) return res.status(401).json({ ok: false, error: 'Kullanıcı adı veya şifre hatalı.' });
  let matches = false;
  try {
    const attempted = Buffer.from(hashPassword(password, account.salt), 'hex');
    const actual = Buffer.from(account.passwordHash, 'hex');
    matches = attempted.length === actual.length && crypto.timingSafeEqual(attempted, actual);
  } catch (_) { matches = false; }
  if (!matches) return res.status(401).json({ ok: false, error: 'Kullanıcı adı veya şifre hatalı.' });
  const session = makeSession(account);
  const nextSessions = { ...sessions, [session.key]: session.value };
  await writeDocuments({ 'sessions.json': nextSessions });
  sessions = nextSessions;
  return res.json({ ok: true, token: session.token, account: publicAccount(account) });
})));

app.get('/api/me', requireAccount, (req, res) => res.json({ ok: true, account: publicAccount(req.account) }));

app.put('/api/profile/avatar', requireAccount, asyncRoute((req, res) => withMutation(async () => {
  const avatar = String(req.body?.avatar || '');
  if (avatar && (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(avatar) || avatar.length > 260000)) {
    return res.status(400).json({ ok: false, error: 'Fotoğraf geçersiz veya çok büyük. Daha küçük bir görsel seç.' });
  }
  const nextAccount = { ...req.account, avatar: avatar || null };
  const nextAccounts = { ...accounts, [nextAccount.id]: nextAccount };
  await writeDocuments({ 'accounts.json': nextAccounts });
  accounts = nextAccounts;
  req.account = nextAccount;
  socketAccountRefresh(nextAccount);
  return res.json({ ok: true, account: publicAccount(nextAccount) });
})));

app.put('/api/profile', requireAccount, asyncRoute((req, res) => withMutation(async () => {
  const nickname = String(req.body?.nickname ?? req.account.nickname ?? req.account.username).trim();
  const bio = String(req.body?.bio ?? req.account.bio ?? '').trim();
  const banner = String(req.body?.banner ?? req.account.banner ?? '');
  if (nickname.length < 2 || nickname.length > 20) return res.status(400).json({ ok: false, error: 'Takma ad 2-20 karakter olmalı.' });
  if (bio.length > 160) return res.status(400).json({ ok: false, error: 'Açıklama en fazla 160 karakter olabilir.' });
  if (banner && (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(banner) || banner.length > 420000)) {
    return res.status(400).json({ ok: false, error: 'Banner geçersiz veya çok büyük. Daha küçük bir görsel seç.' });
  }
  const nextAccount = { ...req.account, nickname, bio, banner: banner || null };
  const previousDisplayName = req.account.nickname || req.account.username;
  const nextStats = { ...stats };
  if (previousDisplayName !== nickname && Number(nextStats[previousDisplayName] || 0) > 0) {
    nextStats[nickname] = Number(nextStats[nickname] || 0) + Number(nextStats[previousDisplayName] || 0);
    delete nextStats[previousDisplayName];
  }
  const nextAccounts = { ...accounts, [nextAccount.id]: nextAccount };
  await writeDocuments({ 'accounts.json': nextAccounts, 'state.json': { pixels, stats: nextStats, history } });
  accounts = nextAccounts;
  stats = nextStats;
  req.account = nextAccount;
  socketAccountRefresh(nextAccount);
  return res.json({ ok: true, account: publicAccount(nextAccount) });
})));

function socketAccountRefresh(account) {
  for (const [id, socketId] of onlineAccounts) {
    if (id === account.id) {
      const target = io.sockets.sockets.get(socketId);
      if (target) { target.data.account = account; target.data.username = account.nickname || account.username; target.emit('auth:ready', publicAccount(account)); }
    }
  }
}

app.get('/api/profile/:username', (req, res) => {
  const target = String(req.params.username || '').toLowerCase();
  const account = Object.values(accounts).find(item => item.usernameLower === target);
  if (!account) return res.status(404).json({ ok: false, error: 'Oyuncu bulunamadı.' });
  return res.json({ ok: true, profile: {
    username: account.username,
    nickname: account.nickname || account.username,
    bio: account.bio || '',
    banner: account.banner || null,
    avatar: account.avatar || null,
    pixelsPlaced: Number(account.pixelsPlaced || 0),
    createdAt: account.createdAt
  } });
});

app.post('/api/logout', requireAccount, asyncRoute((req, res) => withMutation(async () => {
  const nextSessions = { ...sessions };
  delete nextSessions[req.tokenHash];
  await writeDocuments({ 'sessions.json': nextSessions });
  sessions = nextSessions;
  return res.json({ ok: true });
})));

app.get('/api/admin/reports', requireAccount, (req, res) => {
  if (!isAdmin(req.account)) return res.status(403).json({ ok: false, error: 'Yetki yok.' });
  return res.json({ ok: true, reports: reports.filter(report => report.status === 'open').slice(-100).reverse() });
});
app.post('/api/admin/reports/:id/resolve', requireAccount, asyncRoute((req, res) => withMutation(async () => {
  if (!isAdmin(req.account)) return res.status(403).json({ ok: false, error: 'Yetki yok.' });
  const index = reports.findIndex(item => item.id === req.params.id);
  if (index < 0) return res.status(404).json({ ok: false, error: 'Bildirim bulunamadı.' });
  const nextReports = reports.map((item, i) => i === index ? { ...item, status: 'reviewed', reviewedBy: req.account.username, reviewedAt: Date.now() } : item);
  await writeDocuments({ 'reports.json': nextReports });
  reports = nextReports;
  return res.json({ ok: true });
})));
app.post('/api/admin/reports/:id/remove-pixel', requireAccount, asyncRoute((req, res) => withMutation(async () => {
  if (!isAdmin(req.account)) return res.status(403).json({ ok: false, error: 'Yetki yok.' });
  const report = reports.find(item => item.id === req.params.id);
  if (!report) return res.status(404).json({ ok: false, error: 'Bildirim bulunamadı.' });
  const nextPixels = { ...pixels };
  const nextHistory = { ...history };
  const pixel = nextPixels[report.key];
  if (pixel) delete nextPixels[report.key];
  const nextReports = reports.map(item => item.id === report.id ? { ...item, status: 'removed', reviewedBy: req.account.username, reviewedAt: Date.now() } : item);
  const nextTotal = Object.keys(nextPixels).length;
  const stateNext = { pixels: nextPixels, stats, history: nextHistory };
  await writeDocuments({ 'state.json': stateNext, 'reports.json': nextReports });
  pixels = nextPixels; history = nextHistory; reports = nextReports; totalPixels = nextTotal; rebuildChunks();
  if (pixel) io.emit('pixel:removed', { x: pixel.x, y: pixel.y });
  emitStats();
  return res.json({ ok: true });
})));

function clampInt(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.max(min, Math.min(max, Math.floor(number)));
}
function leaderboard() {
  return Object.entries(stats).map(([name, count]) => ({ name, count: Number(count) || 0 }))
    .sort((a, b) => b.count - a.count).slice(0, 10);
}
function emitStats() {
  io.emit('world:stats', { totalPixels, onlinePlayers: io.engine.clientsCount, leaderboard: leaderboard() });
}
function pushHistory(key, previous, next) {
  if (!history[key]) history[key] = [];
  history[key].push({ previous: previous ? { ...previous } : null, next: { ...next } });
  if (history[key].length > 10) history[key].shift();
}
function emitPixel(pixel) {
  io.emit('pixel:placed', {
    x: pixel.x, y: pixel.y, color: pixel.color, by: pixel.by,
    accountId: pixel.accountId || null
  });
}
function worldOverview() {
  const list = Object.values(pixels);
  return list.length > MAX_OVERVIEW_PIXELS ? list.slice(-MAX_OVERVIEW_PIXELS) : list;
}
function sendInitialWorld(socket) {
  socket.emit('world:init', { worldSize: WORLD_SIZE, chunkSize: CHUNK_SIZE, energyMax: ENERGY_MAX, energyCost: ENERGY_COST, energyRegen: ENERGY_REGEN_PER_SECOND, totalPixels });
  socket.emit('world:overview', worldOverview());
  socket.emit('chat:history', chatMessages.slice(-MAX_CHAT_HISTORY));
  emitStats();
}
function attachSocketAccount(socket) {
  const token = socket.handshake.auth && socket.handshake.auth.token;
  const account = accountFromToken(token);
  socket.data.account = account;
  socket.data.username = account ? (account.nickname || account.username) : 'Misafir';
  if (account) {
    onlineAccounts.set(account.id, socket.id);
    socket.emit('auth:ready', publicAccount(account));
  }
}

io.use((socket, next) => {
  socket.data.account = accountFromToken(socket.handshake.auth && socket.handshake.auth.token);
  next();
});

io.on('connection', socket => {
  attachSocketAccount(socket);
  socket.data.lastPaintAt = 0;
  socket.data.lastChatAt = 0;
  socket.data.lastViewportAt = 0;
  socket.emit('storage:status', { ready: !USE_DATABASE || dbReady });
  if (!USE_DATABASE || dbReady) sendInitialWorld(socket);

  socket.on('session:refresh', () => {
    attachSocketAccount(socket);
    sendInitialWorld(socket);
  });

  socket.on('viewport:request', bounds => {
    if (USE_DATABASE && !dbReady) return;
    const now = Date.now();
    if (now - socket.data.lastViewportAt < 100) return;
    socket.data.lastViewportAt = now;
    const minX = clampInt(bounds && bounds.minX, 0, WORLD_SIZE - 1);
    const minY = clampInt(bounds && bounds.minY, 0, WORLD_SIZE - 1);
    const maxX = clampInt(bounds && bounds.maxX, 0, WORLD_SIZE - 1);
    const maxY = clampInt(bounds && bounds.maxY, 0, WORLD_SIZE - 1);
    if ([minX, minY, maxX, maxY].some(value => value === null) || maxX < minX || maxY < minY || maxX - minX > 12000 || maxY - minY > 12000) return;
    const result = [];
    for (let cy = Math.floor(minY / CHUNK_SIZE); cy <= Math.floor(maxY / CHUNK_SIZE); cy++) {
      for (let cx = Math.floor(minX / CHUNK_SIZE); cx <= Math.floor(maxX / CHUNK_SIZE); cx++) {
        const bucket = chunks.get(chunkKey(cx, cy));
        if (!bucket) continue;
        for (const pixel of bucket) {
          if (pixel.x >= minX && pixel.x <= maxX && pixel.y >= minY && pixel.y <= maxY) result.push(pixel);
        }
      }
    }
    socket.emit('viewport:data', { pixels: result });
  });

  socket.on('pixel:place', async payload => withMutation(async () => {
    try {
      if (USE_DATABASE && !dbReady) return socket.emit('pixel:rejected', { reason: 'storage', message: 'Veritabanı bağlantısı kuruluyor. Biraz sonra tekrar dene.' });
      const account = socket.data.account;
      if (!account) return socket.emit('pixel:rejected', { reason: 'auth', message: 'Piksel koymak için giriş yapmalısın.' });
      const now = Date.now();
      if (now - socket.data.lastPaintAt < 45) return;
      socket.data.lastPaintAt = now;
      const x = clampInt(payload && payload.x, 0, WORLD_SIZE - 1);
      const y = clampInt(payload && payload.y, 0, WORLD_SIZE - 1);
      const color = String(payload && payload.color || '').toLowerCase();
      if (x === null || y === null || !/^#[0-9a-f]{6}$/.test(color)) return;
      if (!isLandWorld(x, y, WORLD_SIZE)) return socket.emit('pixel:rejected', { reason: 'water', message: 'Burası su alanı. Yalnızca karaya piksel koyabilirsin.' });

      const energyBefore = currentEnergy(account, now);
      if (energyBefore < ENERGY_COST) return socket.emit('pixel:rejected', { reason: 'energy', message: 'Enerjin yetersiz. Yenilenmesini bekle.' , energy: energyBefore });
      const oldEnergy = Number(account.energy ?? ENERGY_MAX);
      const oldEnergyUpdatedAt = Number(account.energyUpdatedAt || now);
      account.energy = Math.max(0, energyBefore - ENERGY_COST);
      account.energyUpdatedAt = now;
      const key = `${x},${y}`;
      const previous = pixels[key] || null;
      const statName = account.nickname || account.username;
      const oldStats = stats[statName] || 0;
      const oldPlaced = Number(account.pixelsPlaced || 0);
      const pixel = { x, y, color, by: account.nickname || account.username, accountId: account.id, at: now };
      pixels[key] = pixel;
      updateChunkPixel(x, y, pixel);
      if (!previous) totalPixels++;
      stats[statName] = oldStats + 1;
      account.pixelsPlaced = oldPlaced + 1;
      accounts[account.id] = account;

      try {
        await writeDocuments({ 'state.json': stateDocument(), 'accounts.json': accounts });
      } catch (error) {
        if (previous) pixels[key] = previous; else delete pixels[key];
        updateChunkPixel(x, y, previous);
        if (!previous) totalPixels = Math.max(0, totalPixels - 1);
        if (oldStats) stats[statName] = oldStats; else delete stats[statName];
        account.pixelsPlaced = oldPlaced;
        account.energy = oldEnergy;
        account.energyUpdatedAt = oldEnergyUpdatedAt;
        return socket.emit('pixel:rejected', { reason: 'storage', message: 'Piksel kaydedilemedi. Bağlantı düzelince tekrar dene.' });
      }
      socket.data.account = account;
      emitPixel(pixel);
      socket.emit('pixel:accepted', { energy: account.energy, energyUpdatedAt: account.energyUpdatedAt });
      emitStats();
    } catch (error) {
      console.error('[pixel] placement failed:', error.message);
      socket.emit('pixel:rejected', { reason: 'server', message: 'Piksel yerleştirilemedi. Tekrar dene.' });
    }
  }));

  socket.on('pixel:report', async payload => withMutation(async () => {
    try {
      if (!socket.data.account) return socket.emit('action:error', { message: 'Bildirim göndermek için giriş yapmalısın.' });
      const x = clampInt(payload && payload.x, 0, WORLD_SIZE - 1);
      const y = clampInt(payload && payload.y, 0, WORLD_SIZE - 1);
      if (x === null || y === null) return;
      const key = `${x},${y}`;
      const pixel = pixels[key];
      if (!pixel) return socket.emit('action:error', { message: 'Bu konumda bildirilecek piksel yok.' });
      const duplicate = reports.some(report => report.key === key && report.reporterId === socket.data.account.id && Date.now() - report.at < 3600000);
      if (duplicate) return socket.emit('action:error', { message: 'Bu pikseli yakın zamanda bildirmişsin.' });
      const nextReports = [...reports, {
        id: crypto.randomUUID(), key, x, y, pixelBy: pixel.by,
        reporterId: socket.data.account.id, reporter: socket.data.username,
        at: Date.now(), status: 'open'
      }].slice(-500);
      await writeDocuments({ 'reports.json': nextReports });
      reports = nextReports;
      socket.emit('report:received');
    } catch (error) {
      socket.emit('action:error', { message: 'Bildirim kaydedilemedi. Tekrar dene.' });
    }
  }));

  socket.on('chat:send', async raw => withMutation(async () => {
    try {
      if (USE_DATABASE && !dbReady) return socket.emit('chat:error', { message: 'Sohbet veritabanına bağlanılıyor. Biraz sonra tekrar dene.' });
      if (!socket.data.account) return socket.emit('chat:error', { message: 'Sohbet için giriş yapmalısın.' });
      const now = Date.now();
      if (now - socket.data.lastChatAt < CHAT_COOLDOWN_MS) return;
      const message = String(raw || '').replace(/[<>]/g, '').trim().slice(0, MAX_CHAT_LENGTH);
      if (!message) return;
      socket.data.lastChatAt = now;
      const entry = {
        id: crypto.randomUUID(), name: socket.data.account.nickname || socket.data.account.username,
        accountId: socket.data.account.id, avatar: socket.data.account.avatar || null,
        message, time: now
      };
      const nextMessages = [...chatMessages, entry].slice(-MAX_CHAT_HISTORY);
      await writeDocuments({ 'chat.json': nextMessages });
      chatMessages = nextMessages;
      io.emit('chat:message', entry);
    } catch (error) {
      console.error('[chat] save failed:', error.message);
      socket.emit('chat:error', { message: 'Mesaj kaydedilemedi. Bağlantı düzelince tekrar dene.' });
    }
  }));

  socket.on('disconnect', () => {
    if (socket.data.account && onlineAccounts.get(socket.data.account.id) === socket.id) onlineAccounts.delete(socket.data.account.id);
    emitStats();
  });
});

function refreshSocketsAfterStorageReady() {
  for (const socket of io.sockets.sockets.values()) {
    attachSocketAccount(socket);
    socket.emit('storage:ready');
    sendInitialWorld(socket);
  }
}

function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
async function loadDatabaseOnce(client) {
  await client.query(`CREATE TABLE IF NOT EXISTS pixel_world_store (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  const result = await client.query('SELECT key, value FROM pixel_world_store');
  const stored = Object.fromEntries(result.rows.map(row => [row.key, row.value]));
  if (result.rows.length) applyStoredDocuments(stored);

  const missing = {};
  const defaults = {
    'state.json': stateDocument(),
    'accounts.json': accounts,
    'sessions.json': sessions,
    'reports.json': reports,
    'chat.json': chatMessages
  };
  for (const [key, value] of Object.entries(defaults)) if (!(key in stored)) missing[key] = value;
  for (const [key, value] of Object.entries(missing)) {
    await client.query(
      `INSERT INTO pixel_world_store (key, value, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (key) DO NOTHING`,
      [key, JSON.stringify(value)]
    );
  }
  dbLoaded = true;
  console.log(result.rows.length ? '[storage] Neon verileri yüklendi.' : '[storage] Neon veritabanı ilk kez hazırlandı.');
}

async function superviseDatabase() {
  if (!USE_DATABASE) {
    console.log('[storage] DATABASE_URL yok; yerel dosya deposu kullanılıyor.');
    return;
  }
  dbPool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false },
    max: 3,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 8000,
    keepAlive: true
  });
  dbPool.on('error', error => {
    dbReady = false;
    storageLastError = error.message;
    console.error('[storage] PostgreSQL bağlantısı koptu:', error.message);
  });

  let waitMs = 2500;
  while (true) {
    let client;
    try {
      client = await dbPool.connect();
      if (!dbLoaded) await loadDatabaseOnce(client);
      else await client.query('SELECT 1');
      client.release();
      client = null;
      const wasReady = dbReady;
      dbReady = true;
      storageLastError = '';
      if (!wasReady) {
        console.log('[storage] Neon bağlantısı hazır.');
        refreshSocketsAfterStorageReady();
      }
      waitMs = 20000;
    } catch (error) {
      if (client) client.release();
      dbReady = false;
      storageLastError = error.message;
      console.error('[storage] Neon bağlantısı başarısız; yeniden denenecek:', error.message);
      waitMs = Math.min(30000, Math.max(3000, waitMs * 1.5));
    }
    await delay(waitMs);
  }
}

server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`[server] PixelBaykal 6.0 dinliyor: 0.0.0.0:${PORT}`);
  if (!USE_DATABASE) console.warn('[storage] UYARI: DATABASE_URL tanımlı değil. Render yeniden dağıtımlarında hesaplar kalıcı olmayabilir.');
  superviseDatabase().catch(error => console.error('[storage] Supervisor error:', error.message));
});

app.use('/api', (_req, res) => res.status(404).json({ ok: false, error: 'API adresi bulunamadı.' }));
app.use((error, req, res, _next) => {
  console.error('[http] request error:', error.message);
  if (res.headersSent) return;
  const status = Number(error.status || error.statusCode) || 500;
  if (req.path.startsWith('/api/')) {
    return res.status(status).json({ ok: false, error: status === 413 ? 'Gönderilen dosya çok büyük.' : 'Sunucuda beklenmeyen bir hata oluştu. Biraz sonra tekrar dene.' });
  }
  return res.status(status).send('Sunucuda beklenmeyen bir hata oluştu.');
});
