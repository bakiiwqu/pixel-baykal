'use strict';

const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const { Pool } = require('pg');
const { isLandWorld, isLandWorldCell } = require('./public/land-data.js');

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
const ENERGY_MAX = 500;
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
const ENERGY_POOLS_FILE = path.join(DATA_DIR, 'energy-pools.json');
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
let energyPools = readJson(ENERGY_POOLS_FILE, {});
let templates = readJson(path.join(DATA_DIR, 'templates.json'), {});
let clans = readJson(path.join(DATA_DIR, 'clans.json'), {});
let posts = readJson(path.join(DATA_DIR, 'posts.json'), []);
const chatReports = [];
const recentChat = new Map();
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

// Batch world writes instead of committing the entire world JSON for every single pixel.
// Pixel changes are broadcast immediately; snapshots are persisted shortly afterward.
let worldPersistTimer = null;
let worldPersistInFlight = false;
let worldPersistDirty = false;
function scheduleWorldPersistence() {
  worldPersistDirty = true;
  if (worldPersistTimer || worldPersistInFlight) return;
  worldPersistTimer = setTimeout(async () => {
    worldPersistTimer = null;
    if (!worldPersistDirty) return;
    worldPersistDirty = false;
    worldPersistInFlight = true;
    try {
      await writeDocuments({
        'state.json': stateDocument(),
        'accounts.json': accounts,
        'energy-pools.json': energyPools
      });
    } catch (error) {
      worldPersistDirty = true;
      console.error('[world] batched save failed:', error.message);
    } finally {
      worldPersistInFlight = false;
      if (worldPersistDirty) {
        if (!worldPersistTimer) worldPersistTimer = setTimeout(() => {
          worldPersistTimer = null;
          scheduleWorldPersistence();
        }, 1800);
      }
    }
  }, 250);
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
  energyPools = stored['energy-pools.json'] || energyPools;
  templates = stored['templates.json'] || templates;
  clans = stored['clans.json'] || clans;
  posts = stored['posts.json'] || posts;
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
function isOwner(account) { return Boolean(account && (account.role === 'owner' || account.owner === true || account.usernameLower === 'baki')); }
function canUseProfilePerks(account) { return isOwner(account) || Boolean(account && ['admin','moderator'].includes(account.role)); }
function isAdmin(account) {
  const adminName = String(process.env.ADMIN_USERNAME || '').trim().toLowerCase();
  return isOwner(account) || Boolean(account && ['admin','moderator'].includes(account.role)) || Boolean(adminName && account && account.usernameLower === adminName);
}
function ipHash(ip) { return crypto.createHash('sha256').update(String(ip || 'unknown').replace(/^::ffff:/, '')).digest('hex'); }
function bindEnergyGroup(account, ip) {
  const key = ipHash(ip);
  account.energyGroupHash = key;
  if (!energyPools[key]) energyPools[key] = { energy: Math.min(ENERGY_MAX, Number(account.energy ?? ENERGY_MAX)), updatedAt: Number(account.energyUpdatedAt || Date.now()) };
  return key;
}
function currentEnergy(account, now = Date.now()) {
  const pool = account.energyGroupHash && energyPools[account.energyGroupHash];
  const stored = Math.max(0, Math.min(ENERGY_MAX, Number(pool?.energy ?? account.energy ?? ENERGY_MAX)));
  const updated = Number(pool?.updatedAt ?? account.energyUpdatedAt ?? now);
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
    energy: (isOwner(account) || account.infiniteEnergy) ? ENERGY_MAX : currentEnergy(account),
    infiniteEnergy: Boolean(account.infiniteEnergy),
    energyUpdatedAt: Number((account.energyGroupHash && energyPools[account.energyGroupHash]?.updatedAt) || account.energyUpdatedAt || Date.now()),
    role: isOwner(account) ? 'owner' : (['admin','moderator'].includes(account.role) ? account.role : 'player'),
    owner: isOwner(account), font: account.font || 'default', frame: canUseProfilePerks(account) ? (account.frame || 'none') : 'none', profileBackground: canUseProfilePerks(account) ? (account.profileBackground || 'mint') : 'mint', profileBackgroundImage: canUseProfilePerks(account) ? (account.profileBackgroundImage || null) : null,
    brushSize: isOwner(account) ? 5 : (Number(account.pixelsPlaced || 0) >= 50000 ? 5 : Number(account.pixelsPlaced || 0) >= 10000 ? 3 : 1), muteUntil: Number(account.muteUntil || 0)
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
app.use(express.json({ limit: '4mb', strict: true }));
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
  if (!isOwner(account) && Number(account.banUntil || 0) > Date.now()) return res.status(403).json({ ok:false, error:'Hesabın geçici olarak uzaklaştırıldı.' });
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
  bindEnergyGroup(account, req.ip || req.socket.remoteAddress);
  const session = makeSession(account);
  const nextAccounts = { ...accounts, [account.id]: account };
  const nextSessions = { ...sessions, [session.key]: session.value };
  await writeDocuments({ 'accounts.json': nextAccounts, 'sessions.json': nextSessions, 'energy-pools.json': energyPools });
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
  if (!isOwner(account) && Number(account.banUntil || 0) > Date.now()) return res.status(403).json({ok:false,error:'Hesabın geçici olarak uzaklaştırıldı.'});
  bindEnergyGroup(account, req.ip || req.socket.remoteAddress);
  const session = makeSession(account);
  const nextSessions = { ...sessions, [session.key]: session.value };
  await writeDocuments({ 'sessions.json': nextSessions, 'accounts.json': accounts, 'energy-pools.json': energyPools });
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
  const font = ['default','pixel','serif','mono','rounded','elegant'].includes(req.body?.font) ? req.body.font : (req.account.font || 'default');
  const frame = canUseProfilePerks(req.account) && ['none','gold','rainbow','diamond','fire','ocean','royal','neon'].includes(req.body?.frame) ? req.body.frame : (req.account.frame || 'none');
  const profileBackground = canUseProfilePerks(req.account) && ['mint','sunset','aurora','galaxy','ocean','ember','lavender','gold'].includes(req.body?.profileBackground) ? req.body.profileBackground : (req.account.profileBackground || 'mint');
  const profileBackgroundImage = canUseProfilePerks(req.account) ? String(req.body?.profileBackgroundImage ?? req.account.profileBackgroundImage ?? '') : '';
  if (profileBackgroundImage && (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(profileBackgroundImage) || profileBackgroundImage.length > 360000)) {
    return res.status(400).json({ ok: false, error: 'Arka plan görseli geçersiz veya çok büyük. Daha küçük bir görsel seç.' });
  }
  if (nickname.length < 2 || nickname.length > 20) return res.status(400).json({ ok: false, error: 'Takma ad 2-20 karakter olmalı.' });
  if (bio.length > 160) return res.status(400).json({ ok: false, error: 'Açıklama en fazla 160 karakter olabilir.' });
  if (banner && (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(banner) || banner.length > 420000)) {
    return res.status(400).json({ ok: false, error: 'Banner geçersiz veya çok büyük. Daha küçük bir görsel seç.' });
  }
  const nextAccount = { ...req.account, nickname, bio, banner: banner || null, font, frame, profileBackground, profileBackgroundImage: profileBackgroundImage || null };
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

app.get('/api/leaderboard/daily', requireAccount, (req,res)=>{ const day=new Date().toISOString().slice(0,10); const leaderboard=Object.values(accounts).map(a=>({name:a.nickname||a.username,count:a.dailyPixels?.day===day?Number(a.dailyPixels.count||0):0})).filter(x=>x.count>0).sort((a,b)=>b.count-a.count).slice(0,50); res.json({ok:true,day,leaderboard}); });

app.get('/api/profile/:username', (req, res) => {
  const target = String(req.params.username || '').toLowerCase();
  const account = Object.values(accounts).find(item => item.usernameLower === target || String(item.nickname || '').trim().toLowerCase() === target);
  if (!account) return res.status(404).json({ ok: false, error: 'Oyuncu bulunamadı.' });
  return res.json({ ok: true, profile: {
    username: account.username,
    nickname: account.nickname || account.username,
    bio: account.bio || '',
    banner: account.banner || null,
    font: account.font || 'default', frame: canUseProfilePerks(account) ? (account.frame || 'none') : 'none', profileBackground: canUseProfilePerks(account) ? (account.profileBackground || 'mint') : 'mint', profileBackgroundImage: canUseProfilePerks(account) ? (account.profileBackgroundImage || null) : null, owner: isOwner(account), role: isOwner(account) ? 'owner' : (['admin','moderator'].includes(account.role) ? account.role : 'player'),
    avatar: account.avatar || null,
    pixelsPlaced: Number(account.pixelsPlaced || 0),
    level: Math.floor(Number(account.pixelsPlaced || 0) / 100) + 1,
    rank: Object.values(accounts).sort((a,b)=>Number(b.pixelsPlaced||0)-Number(a.pixelsPlaced||0)).findIndex(item=>item.id===account.id)+1,
    templatesCount: (templates[account.id] || []).length,
    clan: (Object.values(clans).find(item=>item.members.includes(account.id)) || {}).name || null,
    worldTotalPixels: totalPixels,
    createdAt: account.createdAt
  } });
});


function featurePublicTemplate(item) {
  return { id:item.id, name:item.name, image:item.image, width:item.width||512, height:item.height||512, x:item.x, y:item.y, owner:item.owner, createdAt:item.createdAt };
}
app.get('/api/features', (req,res) => {
  const user = accountFromToken(String(req.headers.authorization||'').replace(/^Bearer /,''));
  const ownTemplates = user ? (templates[user.id] || []) : [];
  const ownClan = user ? Object.values(clans).find(c => c.members.includes(user.id)) || null : null;
  return res.json({ ok:true, templates:ownTemplates.map(featurePublicTemplate), clans:Object.values(clans).map(c=>({id:c.id,name:c.name,description:c.description,owner:c.owner,members:c.members.length,memberIds:c.members,image:c.image||null,totalPixels:c.members.reduce((sum,id)=>sum+Number(accounts[id]?.pixelsPlaced||0),0)})), posts:posts.slice(-80).reverse().map(p=>({id:p.id,title:p.title,description:p.description,image:p.image,author:p.author,createdAt:p.createdAt})), clan:ownClan ? {id:ownClan.id,name:ownClan.name,description:ownClan.description,image:ownClan.image||null,owner:ownClan.owner,members:ownClan.members,totalPixels:ownClan.members.reduce((sum,id)=>sum+Number(accounts[id]?.pixelsPlaced||0),0)} : null });
});
app.post('/api/templates', requireAccount, asyncRoute((req,res)=>withMutation(async()=>{
  const name=String(req.body?.name||'Şablon').trim().slice(0,32);
  const image=String(req.body?.image||'');
  const x=clampInt(req.body?.x,0,WORLD_SIZE-1), y=clampInt(req.body?.y,0,WORLD_SIZE-1);
  if(!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(image)||image.length>2200000) return res.status(400).json({ok:false,error:'Görsel geçersiz veya 1.6 MB sınırını aşıyor.'});
  if(x===null||y===null) return res.status(400).json({ok:false,error:'X/Y koordinatları geçersiz.'});
  const width=clampInt(req.body?.width,1,2048)||512, height=clampInt(req.body?.height,1,2048)||512;
  const item={id:crypto.randomUUID(),name,image,x,y,width,height,owner:req.account.username,createdAt:Date.now()};
  const next={...templates,[req.account.id]:[...(templates[req.account.id]||[]),item].slice(-30)};
  await writeDocuments({'templates.json':next}); templates=next;
  res.json({ok:true,template:featurePublicTemplate(item)});
})));
app.put('/api/templates/:id', requireAccount, asyncRoute((req,res)=>withMutation(async()=>{
 const list=templates[req.account.id]||[],index=list.findIndex(t=>t.id===req.params.id);if(index<0)return res.status(404).json({ok:false,error:'Şablon bulunamadı.'});
 const x=clampInt(req.body?.x,0,WORLD_SIZE-1),y=clampInt(req.body?.y,0,WORLD_SIZE-1),width=clampInt(req.body?.width,1,2048),height=clampInt(req.body?.height,1,2048);
 if([x,y,width,height].some(v=>v===null))return res.status(400).json({ok:false,error:'Koordinat veya boyut geçersiz.'});
 const updated={...list[index],x,y,width,height};const next={...templates,[req.account.id]:list.map((t,i)=>i===index?updated:t)};
 await writeDocuments({'templates.json':next});templates=next;res.json({ok:true,template:featurePublicTemplate(updated)});
})));
app.delete('/api/templates/:id', requireAccount, asyncRoute((req,res)=>withMutation(async()=>{
  const next={...templates,[req.account.id]:(templates[req.account.id]||[]).filter(t=>t.id!==req.params.id)};
  await writeDocuments({'templates.json':next}); templates=next; res.json({ok:true});
})));
app.post('/api/posts', requireAccount, asyncRoute((req,res)=>withMutation(async()=>{
  const title=String(req.body?.title||'').trim().slice(0,40), description=String(req.body?.description||'').trim().slice(0,240);
  const chosen=(templates[req.account.id]||[]).find(t=>t.id===String(req.body?.templateId||''));
  const image=chosen?.image || '';
  if(!title||!chosen) return res.status(400).json({ok:false,error:'Gönderi için kendi şablonlarından birini seçmelisin.'});
  const item={id:crypto.randomUUID(),title,description,image,author:req.account.nickname||req.account.username,ownerId:req.account.id,createdAt:Date.now()};
  const next=[...posts,item].slice(-300); await writeDocuments({'posts.json':next}); posts=next; res.json({ok:true,post:item});
})));
app.post('/api/posts/:id/add-template', requireAccount, asyncRoute((req,res)=>withMutation(async()=>{
  const post=posts.find(p=>p.id===req.params.id); if(!post) return res.status(404).json({ok:false,error:'Gönderi bulunamadı.'});
  const x=clampInt(req.body?.x,0,WORLD_SIZE-1), y=clampInt(req.body?.y,0,WORLD_SIZE-1); if(x===null||y===null)return res.status(400).json({ok:false,error:'Koordinat geçersiz.'});
  const item={id:crypto.randomUUID(),name:post.title,image:post.image,x,y,width:512,height:512,owner:req.account.username,createdAt:Date.now()};
  const next={...templates,[req.account.id]:[...(templates[req.account.id]||[]),item].slice(-30)};
  await writeDocuments({'templates.json':next}); templates=next; res.json({ok:true,template:featurePublicTemplate(item)});
})));
app.post('/api/clans', requireAccount, asyncRoute((req,res)=>withMutation(async()=>{
  if(!isOwner(req.account) && Number(req.account.pixelsPlaced||0)<100000)return res.status(403).json({ok:false,error:'Klan kurmak için toplam 100.000 piksel yerleştirmiş olmalısın.'});
  if(Object.values(clans).some(c=>c.members.includes(req.account.id)))return res.status(409).json({ok:false,error:'Zaten bir klana üyesin.'});
  const name=String(req.body?.name||'').trim().slice(0,24), description=String(req.body?.description||'').trim().slice(0,160);
  if(name.length<3)return res.status(400).json({ok:false,error:'Klan adı en az 3 karakter olmalı.'});
  if(Object.values(clans).some(c=>c.name.toLowerCase()===name.toLowerCase()))return res.status(409).json({ok:false,error:'Bu klan adı alınmış.'});
  const image=String(req.body?.image||''); if(image && (!/^data:image\/(png|jpeg|webp);base64,/.test(image)||image.length>700000))return res.status(400).json({ok:false,error:'Klan görseli geçersiz veya çok büyük.'});
  const clan={id:crypto.randomUUID(),name,description,image:image||null,owner:req.account.id,members:[req.account.id],createdAt:Date.now()};
  const next={...clans,[clan.id]:clan}; await writeDocuments({'clans.json':next}); clans=next; res.json({ok:true,clan});
})));
app.put('/api/clans/:id', requireAccount, asyncRoute((req,res)=>withMutation(async()=>{
 const clan=clans[req.params.id];if(!clan)return res.status(404).json({ok:false,error:'Klan bulunamadı.'});
 if(clan.owner!==req.account.id)return res.status(403).json({ok:false,error:'Yalnızca klan sahibi düzenleyebilir.'});
 const name=String(req.body?.name||clan.name).trim().slice(0,24),description=String(req.body?.description??clan.description??'').trim().slice(0,160),image=String(req.body?.image??clan.image??'');
 if(name.length<3)return res.status(400).json({ok:false,error:'Klan adı en az 3 karakter olmalı.'});
 if(Object.values(clans).some(c=>c.id!==clan.id&&c.name.toLowerCase()===name.toLowerCase()))return res.status(409).json({ok:false,error:'Bu klan adı alınmış.'});
 if(image && (!/^data:image\/(png|jpeg|webp);base64,/.test(image)||image.length>700000))return res.status(400).json({ok:false,error:'Klan görseli geçersiz.'});
 const next={...clans,[clan.id]:{...clan,name,description,image:image||null}};await writeDocuments({'clans.json':next});clans=next;res.json({ok:true});
})));
app.delete('/api/admin/clans/:id', requireAccount, asyncRoute(async(req,res)=>withMutation(async()=>{
  if(!isOwner(req.account)&&req.account.role!=='admin')return res.status(403).json({ok:false,error:'Klan silme yetkisi yalnızca Admin ve Owner hesabında.'});
  if(!clans[req.params.id])return res.status(404).json({ok:false,error:'Klan bulunamadı.'});
  const next={...clans};delete next[req.params.id];await writeDocuments({'clans.json':next});clans=next;res.json({ok:true});
})));
app.delete('/api/admin/posts/:id', requireAccount, asyncRoute(async(req,res)=>withMutation(async()=>{
  if(!isOwner(req.account)&&req.account.role!=='admin')return res.status(403).json({ok:false,error:'Gönderi silme yetkisi yalnızca Admin ve Owner hesabında.'});
  const next=posts.filter(p=>p.id!==req.params.id);if(next.length===posts.length)return res.status(404).json({ok:false,error:'Gönderi bulunamadı.'});
  await writeDocuments({'posts.json':next});posts=next;res.json({ok:true});
})));

app.post('/api/clans/:id/join', requireAccount, asyncRoute((req,res)=>withMutation(async()=>{
  if(!isOwner(req.account) && Number(req.account.pixelsPlaced||0)<25000)return res.status(403).json({ok:false,error:'Klana katılmak için toplam 25.000 piksel yerleştirmiş olmalısın.'});
  if(Object.values(clans).some(c=>c.members.includes(req.account.id)))return res.status(409).json({ok:false,error:'Önce mevcut klanından ayrılmalısın.'});
  const clan=clans[req.params.id]; if(!clan)return res.status(404).json({ok:false,error:'Klan bulunamadı.'});
  const next={...clans,[clan.id]:{...clan,members:[...clan.members,req.account.id]}}; await writeDocuments({'clans.json':next}); clans=next; res.json({ok:true});
})));
app.post('/api/clans/leave', requireAccount, asyncRoute((req,res)=>withMutation(async()=>{
  const clan=Object.values(clans).find(c=>c.members.includes(req.account.id)); if(!clan)return res.status(404).json({ok:false,error:'Bir klana üye değilsin.'});
  const next={...clans,[clan.id]:{...clan,members:clan.members.filter(id=>id!==req.account.id)}}; await writeDocuments({'clans.json':next}); clans=next; res.json({ok:true});
})));
app.post('/api/owner/role', requireAccount, asyncRoute((req,res)=>withMutation(async()=>{
  if(!isOwner(req.account))return res.status(403).json({ok:false,error:'Bu işlem yalnızca Owner tarafından yapılabilir.'});
  const target=Object.values(accounts).find(a=>a.usernameLower===String(req.body?.username||'').toLowerCase()); if(!target||isOwner(target))return res.status(404).json({ok:false,error:'Oyuncu bulunamadı.'});
  const role=['player','moderator','admin'].includes(req.body?.role)?req.body.role:'player';
  const next={...target,role}; const all={...accounts,[target.id]:next}; await writeDocuments({'accounts.json':all}); accounts=all; res.json({ok:true});
})));
app.post('/api/owner/ban', requireAccount, asyncRoute(async(req,res)=>{
  const actor=req.account, role=isOwner(actor)?'owner':actor.role;
  if(!['owner','admin','moderator'].includes(role))return res.status(403).json({ok:false,error:'Yetki yok.'});
  const target=Object.values(accounts).find(a=>a.usernameLower===String(req.body?.username||'').toLowerCase());
  if(!target||isOwner(target)||target.role==='admin'&&role!=='owner'||target.role==='moderator'&&role==='moderator')return res.status(403).json({ok:false,error:'Bu hesaba işlem uygulayamazsın.'});
  const minutes=Math.max(0,Math.min(525600,Number(req.body?.minutes??0)));
  if(req.body?.unban)target.banUntil=0; else target.banUntil=minutes?Date.now()+minutes*60000:Number.MAX_SAFE_INTEGER;
  accounts[target.id]=target; await writeDocuments({'accounts.json':accounts});
  if(target.banUntil>Date.now())for(const client of io.sockets.sockets.values())if(client.data.account?.id===target.id)client.disconnect(true);
  res.json({ok:true,banUntil:target.banUntil});
}));
app.post('/api/admin/moderate', requireAccount, asyncRoute(async(req,res)=>{
  const actor=req.account, role=isOwner(actor)?'owner':actor.role;
  if(!['owner','admin','moderator'].includes(role))return res.status(403).json({ok:false,error:'Yetki yok.'});
  const target=Object.values(accounts).find(a=>a.usernameLower===String(req.body?.username||'').toLowerCase());
  if(!target||isOwner(target)||(role==='moderator'&&['admin','moderator'].includes(target.role)))return res.status(403).json({ok:false,error:'Bu hesaba işlem uygulayamazsın.'});
  const action=String(req.body?.action||''),minutes=Math.max(1,Math.min(role==='moderator'?60*24:60*24*30,Number(req.body?.minutes||10)));
  if(action==='mute')target.muteUntil=Date.now()+minutes*60000;
  else if(action==='ban')target.banUntil=Date.now()+minutes*60000;
  else if(action==='unmute')target.muteUntil=0;
  else if(action==='unban')target.banUntil=0;
  else return res.status(400).json({ok:false,error:'Geçersiz işlem.'});
  accounts[target.id]=target;await writeDocuments({'accounts.json':accounts});
  if(action==='ban')for(const client of io.sockets.sockets.values())if(client.data.account?.id===target.id)client.disconnect(true);
  res.json({ok:true,muteUntil:target.muteUntil||0,banUntil:target.banUntil||0});
}));
app.post('/api/admin/infinite-energy', requireAccount, asyncRoute(async(req,res)=>{
  if(!isOwner(req.account)&&req.account.role!=='admin')return res.status(403).json({ok:false,error:'Bu işlem yalnızca Admin ve Owner tarafından yapılabilir.'});
  const target=Object.values(accounts).find(a=>a.usernameLower===String(req.body?.username||'').trim().toLowerCase());
  if(!target||isOwner(target))return res.status(404).json({ok:false,error:'Oyuncu bulunamadı veya Owner hesabı korunuyor.'});
  target.infiniteEnergy=Boolean(req.body?.enabled);accounts[target.id]=target;await writeDocuments({'accounts.json':accounts});
  for(const client of io.sockets.sockets.values())if(client.data.account?.id===target.id){client.data.account=target;client.emit('energy:update',{energy:target.infiniteEnergy?ENERGY_MAX:currentEnergy(target),energyUpdatedAt:Date.now(),energyMax:ENERGY_MAX,energyCost:ENERGY_COST,energyRegen:ENERGY_REGEN_PER_SECOND,infinite:target.infiniteEnergy});}
  res.json({ok:true,enabled:target.infiniteEnergy});
}));

app.post('/api/owner/reset-pixels', requireAccount, asyncRoute(async(req,res)=>{
  if(!isOwner(req.account))return res.status(403).json({ok:false,error:'Yalnızca Owner.'});
  const target=Object.values(accounts).find(a=>a.usernameLower===String(req.body?.username||'').toLowerCase());
  if(!target||isOwner(target))return res.status(404).json({ok:false,error:'Oyuncu bulunamadı.'});
  target.pixelsPlaced=0;target.dailyPixels={day:new Date().toISOString().slice(0,10),count:0};accounts[target.id]=target;
  await writeDocuments({'accounts.json':accounts});res.json({ok:true});
}));
app.post('/api/admin/rb', requireAccount, asyncRoute(async(req,res)=>withMutation(async()=>{
  if(!isOwner(req.account)&&req.account.role!=='admin')return res.status(403).json({ok:false,error:'RB yalnızca Admin ve Owner kullanabilir.'});
  const x1=clampInt(req.body?.x1,0,WORLD_SIZE-1),y1=clampInt(req.body?.y1,0,WORLD_SIZE-1),x2=clampInt(req.body?.x2,0,WORLD_SIZE-1),y2=clampInt(req.body?.y2,0,WORLD_SIZE-1);
  if([x1,y1,x2,y2].some(v=>v===null))return res.status(400).json({ok:false,error:'Geçersiz RB alanı.'});
  const minX=Math.min(x1,x2),maxX=Math.max(x1,x2),minY=Math.min(y1,y2),maxY=Math.max(y1,y2);
  if((maxX-minX+1)*(maxY-minY+1)>250000)return res.status(400).json({ok:false,error:'RB alanı en fazla 250.000 hücre olabilir.'});
  const next={...pixels};let removed=[];
  for(const [key,pixel] of Object.entries(next)){if(pixel.x>=minX&&pixel.x<=maxX&&pixel.y>=minY&&pixel.y<=maxY){removed.push(pixel);delete next[key];}}
  if(!removed.length)return res.json({ok:true,removed:0});
  await writeDocuments({'state.json':{pixels:next,stats,history}});pixels=next;totalPixels=Object.keys(next).length;rebuildChunks();
  io.emit('pixels:reset-area',{x1:minX,y1:minY,x2:maxX,y2:maxY});emitStats();res.json({ok:true,removed:removed.length});
})));

app.post('/api/logout', requireAccount, asyncRoute((req, res) => withMutation(async () => {
  const nextSessions = { ...sessions };
  delete nextSessions[req.tokenHash];
  await writeDocuments({ 'sessions.json': nextSessions });
  sessions = nextSessions;
  return res.json({ ok: true });
})));


app.post('/api/admin/chat-action', requireAccount, asyncRoute((req,res)=>withMutation(async()=>{
  if(!isAdmin(req.account)) return res.status(403).json({ok:false,error:'Yetki yok.'});
  const target=accounts[String(req.body?.accountId||'')]; if(!target) return res.status(404).json({ok:false,error:'Oyuncu bulunamadı.'});
  if(isOwner(target)) return res.status(403).json({ok:false,error:'Owner hesabına işlem uygulanamaz.'});
  const action=String(req.body?.action||''); const now=Date.now();
  if(action==='mute') target.muteUntil=now+60*60*1000;
  else if(action==='ban') target.banUntil=now+24*60*60*1000;
  else if(action==='unmute') target.muteUntil=0;
  else return res.status(400).json({ok:false,error:'Geçersiz işlem.'});
  accounts[target.id]=target; await writeDocuments({'accounts.json':accounts});
  if(action==='ban'){for(const client of io.sockets.sockets.values())if(client.data.account?.id===target.id)client.disconnect(true);}
  return res.json({ok:true});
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
  if (account) bindEnergyGroup(account, socket.handshake.headers['x-forwarded-for']?.split(',')[0]?.trim() || socket.handshake.address);
  socket.data.account = account;
  socket.data.username = account ? (account.nickname || account.username) : 'Misafir';
  if (account) {
    onlineAccounts.set(account.id, socket.id);
    if (!account.energyGroupHash) { accounts[account.id]=account; writeDocuments({'accounts.json':accounts,'energy-pools.json':energyPools}).catch(error=>console.warn('[energy] group persist:',error.message)); }
    socket.emit('auth:ready', publicAccount(account));
    socket.emit('energy:update',{energy:(isOwner(account)||account.infiniteEnergy)?ENERGY_MAX:currentEnergy(account),energyUpdatedAt:Number((account.energyGroupHash&&energyPools[account.energyGroupHash]?.updatedAt)||Date.now()),energyMax:ENERGY_MAX,energyCost:ENERGY_COST,energyRegen:ENERGY_REGEN_PER_SECOND,infinite:Boolean(account.infiniteEnergy)});
  }
}

io.use((socket, next) => {
  const account = accountFromToken(socket.handshake.auth && socket.handshake.auth.token);
  if (account && !isOwner(account) && Number(account.banUntil || 0) > Date.now()) return next(new Error('Hesabın geçici olarak uzaklaştırıldı.'));
  socket.data.account = account;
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

  socket.on('pixel:place', payload => {
    const requestId = String(payload?.requestId || '');
    const reject = (reason, message, extra = {}) => socket.emit('pixel:rejected', { requestId, reason, message, ...extra });
    try {
      if (USE_DATABASE && !dbReady) return reject('storage', 'Veritabanı bağlantısı kuruluyor. Biraz sonra tekrar dene.');
      const account = socket.data.account;
      if (!account) return reject('auth', 'Piksel koymak için giriş yapmalısın.');
      const now = Date.now();
      if (now - Number(socket.data.lastPaintAt || 0) < 10) return reject('rate', 'Biraz daha yavaş çiz.');
      socket.data.lastPaintAt = now;
      const x = clampInt(payload && payload.x, 0, WORLD_SIZE - 1);
      const y = clampInt(payload && payload.y, 0, WORLD_SIZE - 1);
      const color = String(payload && payload.color || '').toLowerCase();
      if (x === null || y === null || !/^#[0-9a-f]{6}$/.test(color)) return reject('invalid', 'Geçersiz piksel.');
      const requested = Number(payload?.brushSize || 1);
      const allowed = (isOwner(account) || account.role === 'admin') ? [1,3,5] : (Number(account.pixelsPlaced || 0) >= 50000 ? [1,3,5] : Number(account.pixelsPlaced || 0) >= 10000 ? [1,3] : [1]);
      const brushSize = allowed.includes(requested) ? requested : 1;
      const half = Math.floor(brushSize / 2);
      const cells = [];
      for (let dy=-half; dy<=half; dy++) for (let dx=-half; dx<=half; dx++) {
        const px=x+dx, py=y+dy;
        if (px>=0 && py>=0 && px<WORLD_SIZE && py<WORLD_SIZE) {
          if (payload?.landOnly && !isLandWorldCell(px, py, WORLD_SIZE)) continue;
          const existing = pixels[`${px},${py}`] || null;
          // Empty map background is already white. Never create a white pixel
          // on an empty cell, and never charge for repainting the same color.
          if (!existing && color === '#ffffff') continue;
          if (existing && String(existing.color || '').toLowerCase() === color) continue;
          cells.push({x:px,y:py});
        }
      }
      if (!cells.length) return reject('nochange', color === '#ffffff' ? 'Boş alana beyaz piksel koyamazsın; aynı renk de yeniden boyanmaz.' : 'Bu alanda boyanacak yeni renkli piksel yok.');
      const groupKey = account.energyGroupHash || bindEnergyGroup(account, socket.handshake.address);
      const pool = energyPools[groupKey] || (energyPools[groupKey]={energy:ENERGY_MAX,updatedAt:now});
      const hasInfiniteEnergy = isOwner(account) || Boolean(account.infiniteEnergy);
      const energyBefore = hasInfiniteEnergy ? ENERGY_MAX : currentEnergy(account, now);
      const cost = hasInfiniteEnergy ? 0 : cells.length * ENERGY_COST;
      if (energyBefore < cost) return reject('energy', `Bu fırça için ${cost} enerji gerekiyor.`, { energy:energyBefore });
      pool.energy = hasInfiniteEnergy ? ENERGY_MAX : Math.max(0, energyBefore-cost);
      pool.updatedAt = now;
      const statName = account.nickname || account.username;
      let addedPixels = 0;
      const created = [];
      for (const cell of cells) {
        const key = `${cell.x},${cell.y}`;
        const previous = pixels[key] || null;
        const pixel = { x:cell.x, y:cell.y, color, by:statName, accountId:account.id, at:now };
        pixels[key] = pixel;
        updateChunkPixel(cell.x, cell.y, pixel);
        created.push(pixel);
        if (!previous) { totalPixels++; addedPixels++; }
      }
      stats[statName] = Number(stats[statName] || 0) + cells.length;
      account.pixelsPlaced = Number(account.pixelsPlaced || 0) + cells.length;
      const dayKey = new Date(now).toISOString().slice(0,10);
      account.dailyPixels = account.dailyPixels && account.dailyPixels.day === dayKey ? account.dailyPixels : { day: dayKey, count: 0 };
      account.dailyPixels.count = Number(account.dailyPixels.count || 0) + cells.length;
      account.energy = pool.energy;
      account.energyUpdatedAt = now;
      accounts[account.id] = account;
      socket.data.account = account;

      // Notify all clients and acknowledge immediately; database persistence is batched.
      io.emit('pixels:placed', created.map(pixel => ({ x:pixel.x, y:pixel.y, color:pixel.color, by:pixel.by, accountId:pixel.accountId || null })));
      socket.emit('pixel:accepted', {
        requestId,
        energy:hasInfiniteEnergy?ENERGY_MAX:pool.energy,
        energyUpdatedAt:pool.updatedAt,
        placed:cells.length,
        brushSize,
        pixelsPlaced:account.pixelsPlaced,
        addedPixels
      });
      emitStats();
      scheduleWorldPersistence();
    } catch(error) {
      console.error('[pixel] placement failed:', error.message);
      reject('server', 'Piksel yerleştirilemedi. Tekrar dene.');
    }
  });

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
      if (USE_DATABASE && !dbReady) return socket.emit('chat:error',{message:'Sohbet veritabanına bağlanılıyor.'});
      const account=socket.data.account;
      if(!account) return socket.emit('chat:error',{message:'Sohbet için giriş yapmalısın.'});
      const now=Date.now();
      if(!isOwner(account) && Number(account.banUntil||0)>now) return socket.emit('chat:error',{message:'Sohbet erişimin geçici olarak engellendi.'});
      if(!isOwner(account) && Number(account.muteUntil||0)>now) return socket.emit('chat:error',{message:`Susturuldun. ${Math.ceil((account.muteUntil-now)/1000)} saniye sonra tekrar deneyebilirsin.`});
      const message=String(raw?.message ?? raw ?? '').replace(/[<>]/g,'').trim().slice(0,MAX_CHAT_LENGTH);
      if(!message) return;
      const history=recentChat.get(account.id)||[];
      const fresh=history.filter(t=>now-t<8000); fresh.push(now); recentChat.set(account.id,fresh);
      if(!isOwner(account) && fresh.length>=5) {
        account.chatStrikes=Number(account.chatStrikes||0)+1;
        if(account.chatStrikes>=2) { account.banUntil=now+24*60*60*1000; account.muteUntil=0; }
        else account.muteUntil=now+60*1000;
        accounts[account.id]=account;
        await writeDocuments({'accounts.json':accounts});
        socket.emit('chat:error',{message:account.banUntil?'Spam nedeniyle 24 saat uzaklaştırıldın.':'Spam nedeniyle 60 saniye susturuldun.'});
        if(account.banUntil) setTimeout(()=>socket.disconnect(true),150);
        return;
      }
      if(now-socket.data.lastChatAt<900) return;
      socket.data.lastChatAt=now;
      const replyTo=String(raw?.replyTo||'');
      const parent=replyTo?chatMessages.find(m=>m.id===replyTo):null;
      const entry={id:crypto.randomUUID(),name:account.nickname||account.username,username:account.username,accountId:account.id,avatar:account.avatar||null,owner:isOwner(account),font:account.font||'default',message,time:now,replyTo:parent?{id:parent.id,name:parent.name,message:parent.message.slice(0,80)}:null};
      const next=[...chatMessages,entry].slice(-MAX_CHAT_HISTORY);
      await writeDocuments({'chat.json':next}); chatMessages=next; io.emit('chat:message',entry);
    } catch(error) { console.error('[chat] save failed:',error.message); socket.emit('chat:error',{message:'Mesaj kaydedilemedi. Tekrar dene.'}); }
  }));

  socket.on('chat:report', async payload => withMutation(async()=>{
    const account=socket.data.account; if(!account) return socket.emit('chat:error',{message:'Bildirmek için giriş yapmalısın.'});
    const target=chatMessages.find(m=>m.id===String(payload?.messageId||''));
    if(!target) return socket.emit('chat:error',{message:'Mesaj bulunamadı.'});
    if(target.accountId===account.id) return socket.emit('chat:error',{message:'Kendi mesajını bildiremezsin.'});
    if(reports.some(r=>r.type==='chat'&&r.messageId===target.id&&r.reporterId===account.id&&Date.now()-r.at<86400000))return socket.emit('chat:error',{message:'Bu mesajı zaten bildirdin.'});
    const next=[...reports,{id:crypto.randomUUID(),type:'chat',messageId:target.id,reportedUser:target.name,reportedAccountId:target.accountId,reporter:account.username,reporterId:account.id,reason:String(payload?.reason||'Uygunsuz sohbet mesajı').slice(0,120),at:Date.now(),status:'open'}].slice(-500);
    try { await writeDocuments({'reports.json':next}); reports=next; socket.emit('report:received'); } catch(_) { socket.emit('chat:error',{message:'Bildirim kaydedilemedi.'}); }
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
    'chat.json': chatMessages,
    'energy-pools.json': energyPools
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
