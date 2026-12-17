const express = require("express");
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Server } = require("socket.io");
const { Pool } = require("pg");
const { isLandWorld } = require("./land");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: true }, maxHttpBufferSize: 1e5 });

const PORT = process.env.PORT || 3000;
const WORLD_SIZE = 65536, WORLD_HEIGHT = 65536, CHUNK_SIZE = 64;
const COOLDOWN_MS = 3000, CHAT_COOLDOWN_MS = 1200, MAX_CHAT_LENGTH = 180;
const DATA_DIR = path.join(__dirname, "data");
const STATE_FILE = path.join(DATA_DIR, "state.json");
const ACCOUNTS_FILE = path.join(DATA_DIR, "accounts.json");
const SESSIONS_FILE = path.join(DATA_DIR, "sessions.json");
const REPORTS_FILE = path.join(DATA_DIR, "reports.json");
fs.mkdirSync(DATA_DIR, { recursive: true });

// Render free instances have an ephemeral filesystem. When DATABASE_URL is set,
// the four JSON documents are also stored in PostgreSQL (for example Neon).
let dbPool = null;
let dbReady = false;
let persistQueue = Promise.resolve();

app.use(express.json({ limit: "350kb" }));
app.use(express.static(path.join(__dirname, "public")));

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (e) { if (e.code !== "ENOENT") console.error("Read error", file, e.message); return fallback; }
}
function writeJson(file, data) {
  const json = JSON.stringify(data);
  const tmp = file + ".tmp";
  fs.writeFile(tmp, json, err => {
    if (err) return console.error("Write error", file, err.message);
    fs.rename(tmp, file, err2 => { if (err2) console.error("Rename error", file, err2.message); });
  });
  if (dbPool && dbReady) {
    const key = path.basename(file);
    persistQueue = persistQueue
      .then(() => dbPool.query(
        "INSERT INTO pixel_world_store (key, value, updated_at) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()",
        [key, json]
      ))
      .catch(err => console.error("Database save error:", err.message));
  }
}
let state = readJson(STATE_FILE, { pixels: {}, stats: {}, history: {} });
let pixels = state.pixels || {}, stats = state.stats || {}, history = state.history || {};
let accounts = readJson(ACCOUNTS_FILE, {});
let sessions = readJson(SESSIONS_FILE, {});
let reports = readJson(REPORTS_FILE, []);
let chatMessages = readJson(path.join(DATA_DIR, "chat.json"), []);
let totalPixels = Object.keys(pixels).length;
const chunks = new Map(), onlineNames = new Map(), onlineAccounts = new Map();

function hashToken(token) { return crypto.createHash("sha256").update(token).digest("hex"); }
function makeToken() { return crypto.randomBytes(32).toString("hex"); }
function safeName(value) { return String(value || "").trim(); }
function validUsername(name) { return /^[a-zA-Z0-9_]{3,18}$/.test(name); }
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}
function createAccount(username, password) {
  const id = crypto.randomUUID();
  const salt = crypto.randomBytes(16).toString("hex");
  accounts[id] = {
    id, username, usernameLower: username.toLowerCase(),
    salt, passwordHash: hashPassword(password, salt),
    createdAt: Date.now(), pixelsPlaced: 0, role: "player"
  };
  writeJson(ACCOUNTS_FILE, accounts);
  return accounts[id];
}
function createSession(account) {
  const token = makeToken();
  sessions[hashToken(token)] = { accountId: account.id, createdAt: Date.now() };
  writeJson(SESSIONS_FILE, sessions);
  return token;
}
function accountFromToken(token) {
  if (!token || typeof token !== "string") return null;
  const session = sessions[hashToken(token)];
  return session ? accounts[session.accountId] || null : null;
}
function publicAccount(account) {
  return { id: account.id, username: account.username, pixelsPlaced: account.pixelsPlaced, avatar: account.avatar || null, role: isAdmin(account) ? "admin" : account.role };
}
function requireAccount(req, res, next) {
  const auth = String(req.headers.authorization || "");
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const account = accountFromToken(token);
  if (!account) return res.status(401).json({ ok: false, error: "Oturum bulunamadı. Yeniden giriş yap." });
  req.account = account;
  req.tokenHash = hashToken(token);
  next();
}

const authAttempts = new Map();
function authRateLimit(req,res,next){
  const ip=String(req.headers["x-forwarded-for"]||req.socket.remoteAddress||"unknown").split(",")[0].trim();
  const now=Date.now(),entry=authAttempts.get(ip)||{count:0,resetAt:now+10*60*1000};
  if(now>entry.resetAt){entry.count=0;entry.resetAt=now+10*60*1000;}
  entry.count++;authAttempts.set(ip,entry);
  if(entry.count>20)return res.status(429).json({ok:false,error:"Çok fazla deneme yapıldı. 10 dakika sonra tekrar dene."});
  next();
}
function isAdmin(account){
  const adminName=String(process.env.ADMIN_USERNAME||"").toLowerCase();
  return Boolean(adminName && account && account.usernameLower===adminName);
}
app.post("/api/register", authRateLimit, (req, res) => {
  const username = safeName(req.body && req.body.username);
  const password = String(req.body && req.body.password || "");
  if (!validUsername(username)) return res.status(400).json({ ok:false, error:"Kullanıcı adı 3-18 karakter olmalı; yalnızca harf, rakam ve _ kullanılabilir." });
  if (password.length < 8 || password.length > 72) return res.status(400).json({ ok:false, error:"Şifre 8-72 karakter arasında olmalı." });
  if (Object.values(accounts).some(a => a.usernameLower === username.toLowerCase())) {
    return res.status(409).json({ ok:false, error:"Bu kullanıcı adı zaten alınmış." });
  }
  const account = createAccount(username, password);
  const token = createSession(account);
  res.json({ ok:true, token, account:publicAccount(account) });
});

app.post("/api/login", authRateLimit, (req, res) => {
  const username = safeName(req.body && req.body.username).toLowerCase();
  const password = String(req.body && req.body.password || "");
  const account = Object.values(accounts).find(a => a.usernameLower === username);
  if (!account) return res.status(401).json({ ok:false, error:"Kullanıcı adı veya şifre hatalı." });
  const attempted = Buffer.from(hashPassword(password, account.salt), "hex");
  const actual = Buffer.from(account.passwordHash, "hex");
  if (attempted.length !== actual.length || !crypto.timingSafeEqual(attempted, actual)) {
    return res.status(401).json({ ok:false, error:"Kullanıcı adı veya şifre hatalı." });
  }
  const token = createSession(account);
  res.json({ ok:true, token, account:publicAccount(account) });
});

app.get("/api/me", requireAccount, (req,res) => res.json({ ok:true, account:publicAccount(req.account) }));
app.put("/api/profile/avatar", requireAccount, (req,res) => {
  const avatar=String(req.body && req.body.avatar || "");
  if(avatar && (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/.test(avatar) || avatar.length>260000))
    return res.status(400).json({ok:false,error:"Fotoğraf geçersiz veya çok büyük. Daha küçük bir görsel seç."});
  req.account.avatar=avatar||null;accounts[req.account.id]=req.account;writeJson(ACCOUNTS_FILE,accounts);
  res.json({ok:true,account:publicAccount(req.account)});
});
app.get("/api/profile/:username", (req,res)=>{
  const a=Object.values(accounts).find(x=>x.usernameLower===String(req.params.username).toLowerCase());
  if(!a)return res.status(404).json({ok:false,error:"Oyuncu bulunamadı."});
  res.json({ok:true,profile:{username:a.username,avatar:a.avatar||null,pixelsPlaced:a.pixelsPlaced||0,createdAt:a.createdAt}});
});
app.post("/api/logout", requireAccount, (req,res) => {
  delete sessions[req.tokenHash]; writeJson(SESSIONS_FILE, sessions);
  res.json({ ok:true });
});
app.get("/api/admin/reports", requireAccount, (req,res) => {
  if(!isAdmin(req.account))return res.status(403).json({ok:false,error:"Yetki yok."});
  res.json({ok:true,reports:reports.filter(r=>r.status==="open").slice(-100).reverse()});
});
app.post("/api/admin/reports/:id/resolve", requireAccount, (req,res) => {
  if(!isAdmin(req.account))return res.status(403).json({ok:false,error:"Yetki yok."});
  const report=reports.find(r=>r.id===req.params.id);
  if(!report)return res.status(404).json({ok:false,error:"Bildirim bulunamadı."});
  report.status="reviewed";report.reviewedBy=req.account.username;report.reviewedAt=Date.now();
  writeJson(REPORTS_FILE,reports);res.json({ok:true});
});
app.post("/api/admin/reports/:id/remove-pixel", requireAccount, (req,res) => {
  if(!isAdmin(req.account))return res.status(403).json({ok:false,error:"Yetki yok."});
  const report=reports.find(r=>r.id===req.params.id);
  if(!report)return res.status(404).json({ok:false,error:"Bildirim bulunamadı."});
  const key=report.key,pixel=pixels[key];
  if(pixel){
    const [x,y]=key.split(",").map(Number);
    delete pixels[key];updateChunkPixel(x,y,null);totalPixels=Math.max(0,totalPixels-1);
    io.emit("pixel:removed",{x,y});
  }
  report.status="removed";report.reviewedBy=req.account.username;report.reviewedAt=Date.now();
  writeJson(REPORTS_FILE,reports);saveState();emitStats();res.json({ok:true});
});
app.get("/health", (_req,res) => res.json({ ok:true, onlinePlayers:io.engine.clientsCount,totalPixels }));

function chunkKey(cx,cy){return `${cx}:${cy}`;}
function indexPixel(p){
  const key=chunkKey(Math.floor(p.x/CHUNK_SIZE),Math.floor(p.y/CHUNK_SIZE));
  if(!chunks.has(key))chunks.set(key,[]);
  chunks.get(key).push(p);
}
for(const p of Object.values(pixels))indexPixel(p);
function updateChunkPixel(x,y,pixel){
  const key=chunkKey(Math.floor(x/CHUNK_SIZE),Math.floor(y/CHUNK_SIZE));
  let bucket=chunks.get(key);
  if(!bucket){if(pixel)indexPixel(pixel);return;}
  const i=bucket.findIndex(p=>p.x===x&&p.y===y);
  if(pixel){if(i>=0)bucket[i]=pixel;else bucket.push(pixel);}
  else if(i>=0)bucket.splice(i,1);
}
let saveTimer;
function saveState(){
  clearTimeout(saveTimer);
  saveTimer=setTimeout(()=>writeJson(STATE_FILE,{pixels,stats,history}),700);
}
function clampInt(v,min,max){
  const n=Number(v);if(!Number.isFinite(n))return null;
  return Math.max(min,Math.min(max,Math.floor(n)));
}
function leaderboard(){
  return Object.entries(stats).map(([name,count])=>({name,count}))
    .sort((a,b)=>b.count-a.count).slice(0,10);
}
function emitStats(){
  io.emit("world:stats",{totalPixels,onlinePlayers:io.engine.clientsCount,leaderboard:leaderboard()});
}
function pushHistory(key, previous, next){
  if(!history[key])history[key]=[];
  history[key].push({previous:previous?{...previous}:null,next:{...next}});
  if(history[key].length>10)history[key].shift();
}
function emitPixel(p){io.emit("pixel:placed",{x:p.x,y:p.y,color:p.color,by:p.by,accountId:p.accountId||null});}

io.use((socket,next)=>{
  const token=socket.handshake.auth && socket.handshake.auth.token;
  socket.data.account=accountFromToken(token);
  next();
});

io.on("connection",socket=>{
  socket.data.username=socket.data.account?socket.data.account.username:"Misafir";
  socket.data.lastPixelAt=0;socket.data.lastChatAt=0;socket.data.lastViewportAt=0;
  socket.emit("world:init",{worldSize:WORLD_SIZE,worldHeight:WORLD_HEIGHT,chunkSize:CHUNK_SIZE,cooldown:COOLDOWN_MS,totalPixels});
  socket.emit("world:overview",Object.values(pixels).slice(-12000).map(p=>({x:p.x,y:p.y,color:p.color,by:p.by,accountId:p.accountId||null})));
  socket.emit("chat:history",chatMessages.slice(-MAX_CHAT_HISTORY));
  if(socket.data.account){
    const a=socket.data.account;
    onlineAccounts.set(a.id,socket.id);
    socket.emit("auth:ready",publicAccount(a));
  }
  emitStats();

  socket.on("viewport:request",bounds=>{
    const now=Date.now();if(now-socket.data.lastViewportAt<100)return;socket.data.lastViewportAt=now;
    const minX=clampInt(bounds&&bounds.minX,0,WORLD_SIZE-1),minY=clampInt(bounds&&bounds.minY,0,WORLD_HEIGHT-1);
    const maxX=clampInt(bounds&&bounds.maxX,0,WORLD_SIZE-1),maxY=clampInt(bounds&&bounds.maxY,0,WORLD_HEIGHT-1);
    if([minX,minY,maxX,maxY].some(v=>v===null)||maxX<minX||maxY<minY||maxX-minX>12000||maxY-minY>12000)return;
    const result=[];
    for(let cy=Math.floor(minY/CHUNK_SIZE);cy<=Math.floor(maxY/CHUNK_SIZE);cy++){
      for(let cx=Math.floor(minX/CHUNK_SIZE);cx<=Math.floor(maxX/CHUNK_SIZE);cx++){
        const bucket=chunks.get(chunkKey(cx,cy));if(!bucket)continue;
        for(const p of bucket)if(p.x>=minX&&p.x<=maxX&&p.y>=minY&&p.y<=maxY)
          result.push({x:p.x,y:p.y,color:p.color,by:p.by,accountId:p.accountId||null});
      }
    }
    socket.emit("viewport:data",{pixels:result});
  });

  socket.on("pixel:place",payload=>{
    const account=socket.data.account;
    if(!account){socket.emit("pixel:rejected",{reason:"auth",message:"Piksel yerleştirmek için hesap aç veya giriş yap."});return;}
    const now=Date.now(),wait=COOLDOWN_MS-(now-socket.data.lastPixelAt);
    if(wait>0){socket.emit("pixel:rejected",{wait});return;}
    const x=clampInt(payload&&payload.x,0,WORLD_SIZE-1),y=clampInt(payload&&payload.y,0,WORLD_HEIGHT-1);
    const color=String(payload&&payload.color||"").toLowerCase();
    if(x===null||y===null||!/^#[0-9a-f]{6}$/.test(color))return;
    if(!isLandWorld(x,y,WORLD_SIZE,WORLD_HEIGHT)){socket.emit("pixel:rejected",{reason:"water",message:"Burasi su alani. Yalnizca karaya piksel koyabilirsin."});return;}
    const key=`${x},${y}`,previous=pixels[key]||null;
    const pixel={x,y,color,by:account.username,accountId:account.id,at:now};
    pushHistory(key,previous,pixel);
    pixels[key]=pixel;updateChunkPixel(x,y,pixel);if(!previous)totalPixels++;
    stats[account.username]=(stats[account.username]||0)+1;
    account.pixelsPlaced=(account.pixelsPlaced||0)+1;accounts[account.id]=account;writeJson(ACCOUNTS_FILE,accounts);
    socket.data.lastPixelAt=now;emitPixel(pixel);
    socket.emit("pixel:accepted",{nextAt:now+COOLDOWN_MS});
    saveState();emitStats();
  });

  socket.on("pixel:undo",()=>{
    const account=socket.data.account;
    if(!account){socket.emit("action:error",{message:"Geri alma için giriş yapmalısın."});return;}
    const candidates=Object.entries(history)
      .filter(([key,items])=>items.length&&pixels[key]&&pixels[key].accountId===account.id)
      .map(([key,items])=>({key,item:items[items.length-1]}))
      .sort((a,b)=>(b.item.next.at||0)-(a.item.next.at||0));
    const target=candidates[0];
    if(!target){socket.emit("action:error",{message:"Geri alınabilecek son pikselin bulunamadı."});return;}
    const [x,y]=target.key.split(",").map(Number);
    const previous=target.item.previous;
    history[target.key].pop();
    if(previous){pixels[target.key]=previous;updateChunkPixel(x,y,previous);emitPixel(previous);}
    else{delete pixels[target.key];updateChunkPixel(x,y,null);totalPixels=Math.max(0,totalPixels-1);io.emit("pixel:removed",{x,y});}
    socket.emit("pixel:undo:done",{x,y});
    saveState();emitStats();
  });

  socket.on("pixel:report",payload=>{
    const x=clampInt(payload&&payload.x,0,WORLD_SIZE-1),y=clampInt(payload&&payload.y,0,WORLD_HEIGHT-1);
    if(x===null||y===null)return;
    const key=`${x},${y}`,pixel=pixels[key];if(!pixel){socket.emit("action:error",{message:"Bu konumda bildirilecek piksel yok."});return;}
    const duplicate=reports.some(r=>r.key===key&&r.reporterId===(socket.data.account&&socket.data.account.id||socket.id)&&Date.now()-r.at<3600000);
    if(duplicate){socket.emit("action:error",{message:"Bu pikseli yakın zamanda bildirmişsin."});return;}
    reports.push({id:crypto.randomUUID(),key,x,y,pixelBy:pixel.by,reporterId:socket.data.account&&socket.data.account.id||socket.id,reporter:socket.data.username,at:Date.now(),status:"open"});
    if(reports.length>500)reports=reports.slice(-500);
    writeJson(REPORTS_FILE,reports);
    socket.emit("report:received");
  });

  socket.on("chat:send",async raw=>{
    const now=Date.now();if(now-socket.data.lastChatAt<CHAT_COOLDOWN_MS)return;
    const message=String(raw||"").replace(/[<>]/g,"").trim().slice(0,MAX_CHAT_LENGTH);
    if(!message)return;socket.data.lastChatAt=now;
    const entry={id:crypto.randomUUID(),name:socket.data.username,accountId:socket.data.account?.id||null,avatar:socket.data.account?.avatar||null,message,time:now};
    chatMessages.push(entry);if(chatMessages.length>MAX_CHAT_HISTORY)chatMessages=chatMessages.slice(-MAX_CHAT_HISTORY);
    try {
      if(dbPool&&dbReady) await dbPool.query("INSERT INTO pixel_world_store (key,value,updated_at) VALUES ('chat.json',$1::jsonb,NOW()) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[JSON.stringify(chatMessages)]);
      else writeJson(path.join(DATA_DIR,"chat.json"),chatMessages);
      io.emit("chat:message",entry);
    } catch(err) { chatMessages=chatMessages.filter(m=>m.id!==entry.id); socket.emit("chat:error",{message:"Mesaj kaydedilemedi. Tekrar dene."}); console.error("Chat save error:",err.message); }
  });

  socket.on("disconnect",()=>{
    if(socket.data.account&&onlineAccounts.get(socket.data.account.id)===socket.id)onlineAccounts.delete(socket.data.account.id);
    emitStats();
  });
});

async function initializeDatabase() {
  if (!process.env.DATABASE_URL) {
    console.log("DATABASE_URL tanımlı değil. Yerel JSON depolama kullanılacak.");
    server.listen(PORT, "0.0.0.0", () => console.log(`PixelBaykal hazır: http://localhost:${PORT}`));
    return;
  }

  dbPool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === "false" ? false : { rejectUnauthorized: false },
    max: 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000
  });

  await dbPool.query(`CREATE TABLE IF NOT EXISTS pixel_world_store (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);

  const result = await dbPool.query("SELECT key, value FROM pixel_world_store");
  if (result.rows.length) {
    const stored = Object.fromEntries(result.rows.map(row => [row.key, row.value]));
    state = stored["state.json"] || state;
    pixels = state.pixels || {};
    stats = state.stats || {};
    history = state.history || {};
    accounts = stored["accounts.json"] || accounts;
    sessions = stored["sessions.json"] || sessions;
    reports = stored["reports.json"] || reports;
    chatMessages = stored["chat.json"] || chatMessages;
    totalPixels = Object.keys(pixels).length;
    chunks.clear();
    for (const pixel of Object.values(pixels)) indexPixel(pixel);
    console.log("Kalıcı PostgreSQL verileri yüklendi.");
  } else {
    const seed = [
      ["state.json", { pixels, stats, history }],
      ["accounts.json", accounts],
      ["sessions.json", sessions],
      ["reports.json", reports],
      ["chat.json", chatMessages]
    ];
    for (const [key, value] of seed) {
      await dbPool.query(
        "INSERT INTO pixel_world_store (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO NOTHING",
        [key, JSON.stringify(value)]
      );
    }
    console.log("PostgreSQL veritabanı ilk kez hazırlandı.");
  }
  dbReady = true;
  server.listen(PORT, "0.0.0.0", () => console.log(`PixelBaykal hazır: http://localhost:${PORT}`));
}

initializeDatabase().catch(err => {
  console.error("Veritabanı başlatılamadı:", err.message);
  process.exit(1);
});
