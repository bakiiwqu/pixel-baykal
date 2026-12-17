'use strict';

const tokenKey = 'pixel-token';
let savedToken = localStorage.getItem(tokenKey) || '';
const socket = io({ auth: { token: savedToken }, reconnection: true, reconnectionAttempts: Infinity, reconnectionDelay: 1200, reconnectionDelayMax: 10000 });
const canvas = document.getElementById('world');
const ctx = canvas.getContext('2d', { alpha: false });
const WORLD_SIZE = 65536;
const LAND = window.PIXELBAYKAL_LAND || [];
const LAKES = window.PIXELBAYKAL_LAKES || [];
const isLandWorld = window.PIXELBAYKAL_IS_LAND;
const COLORS = [
  '#FFFFFF','#E4E4E4','#888888','#222222','#FFA7D1','#E50000',
  '#E59500','#A06A42','#E5D900','#94E044','#02BE01','#00D3DD',
  '#0083C7','#0000EA','#CF6EE4','#820080','#FFB6A2','#FF6B6B',
  '#B84A00','#7A3E1D','#B8E986','#00A86B','#65D9E8','#5B9BD5',
  '#6A5ACD','#C8A2C8','#F4C2C2','#F5F5DC','#708090','#111827'
];

let selectedColor = COLORS[0];
let pixels = new Map();
let camera = { x: WORLD_SIZE / 2, y: WORLD_SIZE / 2, zoom: 0 };
let isLoggedIn = false;
let username = '';
let account = null;
let authMode = 'login';
let chatOpen = false;
let chatUnread = 0;
let energy = 1000;
let energyUpdatedAt = Date.now();
let pencilMode = false;
let lastPencilCell = '';
let lastPencilSentAt = 0;
let toastTimer = null;
let viewTimer = null;
let lastBounds = '';
let pointerMap = new Map();
let panState = null;
let pinchState = null;
let lastConnectionToast = 0;
let restoreTimer = null;
let restoring = false;

function toast(message) {
  const element = document.getElementById('toast');
  element.textContent = message;
  element.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.remove('show'), 2600);
}

function mapY(latitude) {
  return WORLD_SIZE * 0.25 + (WORLD_SIZE * 0.5) * (85 - latitude) / 170;
}

function makeWorldPath(polygon) {
  const ring = polygon[4];
  const path = new Path2D();
  let minX = WORLD_SIZE, minY = WORLD_SIZE, maxX = 0, maxY = 0;
  ring.forEach(([longitude, latitude], index) => {
    const x = (longitude + 180) / 360 * WORLD_SIZE;
    const y = mapY(latitude);
    if (index === 0) path.moveTo(x, y); else path.lineTo(x, y);
    minX = Math.min(minX, x); minY = Math.min(minY, y);
    maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
  });
  path.closePath();
  return { path, minX, minY, maxX, maxY };
}
const landPaths = LAND.map(makeWorldPath);
const lakePaths = LAKES.map(makeWorldPath);

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (!camera.zoom) {
    camera.zoom = Math.min(width / WORLD_SIZE, height / WORLD_SIZE) * 0.96;
    camera.x = WORLD_SIZE / 2;
    camera.y = WORLD_SIZE / 2;
  }
  draw();
  requestViewport();
}
window.addEventListener('resize', resize);

function screenToWorld(screenX, screenY) {
  return {
    x: Math.floor(camera.x + (screenX - canvas.clientWidth / 2) / camera.zoom),
    y: Math.floor(camera.y + (screenY - canvas.clientHeight / 2) / camera.zoom)
  };
}
function worldToScreen(worldX, worldY) {
  return {
    x: (worldX - camera.x) * camera.zoom + canvas.clientWidth / 2,
    y: (worldY - camera.y) * camera.zoom + canvas.clientHeight / 2
  };
}
function visibleBounds() {
  const margin = Math.max(50, Math.ceil(120 / camera.zoom));
  return {
    minX: Math.max(0, Math.floor(camera.x - canvas.clientWidth / camera.zoom / 2) - margin),
    minY: Math.max(0, Math.floor(camera.y - canvas.clientHeight / camera.zoom / 2) - margin),
    maxX: Math.min(WORLD_SIZE - 1, Math.ceil(camera.x + canvas.clientWidth / camera.zoom / 2) + margin),
    maxY: Math.min(WORLD_SIZE - 1, Math.ceil(camera.y + canvas.clientHeight / camera.zoom / 2) + margin)
  };
}

function draw() {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height || !camera.zoom) return;

  ctx.fillStyle = '#9ce7e2';
  ctx.fillRect(0, 0, width, height);

  const bounds = visibleBounds();
  const offsetX = width / 2 - camera.x * camera.zoom;
  const offsetY = height / 2 - camera.y * camera.zoom;

  ctx.save();
  ctx.translate(offsetX, offsetY);
  ctx.scale(camera.zoom, camera.zoom);

  // GSHHS-derived world coastlines: only the actual land shapes are filled.
  ctx.fillStyle = '#f7f8f3';
  ctx.strokeStyle = '#72c8c2';
  ctx.lineWidth = 0.85 / camera.zoom;
  for (const item of landPaths) {
    if (item.maxX < bounds.minX || item.minX > bounds.maxX || item.maxY < bounds.minY || item.minY > bounds.maxY) continue;
    ctx.fill(item.path);
    ctx.stroke(item.path);
  }
  // Lakes are painted back as water and are also excluded by the server land check.
  ctx.fillStyle = '#9ce7e2';
  ctx.strokeStyle = '#72c8c2';
  for (const item of lakePaths) {
    if (item.maxX < bounds.minX || item.minX > bounds.maxX || item.maxY < bounds.minY || item.minY > bounds.maxY) continue;
    ctx.fill(item.path);
    ctx.stroke(item.path);
  }

  // At world view, keep pixels visible as tiny dots; at close zoom, use true 1x1 cells.
  const pixelSize = camera.zoom < 1 ? 1 / camera.zoom : 1;
  for (const pixel of pixels.values()) {
    if (pixel.x < bounds.minX || pixel.x > bounds.maxX || pixel.y < bounds.minY || pixel.y > bounds.maxY) continue;
    ctx.fillStyle = pixel.color;
    ctx.fillRect(pixel.x, pixel.y, pixelSize, pixelSize);
  }
  ctx.restore();

  const center = screenToWorld(width / 2, height / 2);
  const longitude = center.x / WORLD_SIZE * 360 - 180;
  const latitude = 85 - ((center.y - WORLD_SIZE * 0.25) / (WORLD_SIZE * 0.5)) * 170;
  document.getElementById('coordinates').textContent = `${latitude.toFixed(1)}°, ${longitude.toFixed(1)}°`;
}

function requestViewport() {
  clearTimeout(viewTimer);
  viewTimer = setTimeout(() => {
    if (!socket.connected || camera.zoom < 0.075) return;
    const bounds = visibleBounds();
    const key = [Math.floor(bounds.minX / 64), Math.floor(bounds.minY / 64), Math.floor(bounds.maxX / 64), Math.floor(bounds.maxY / 64)].join(':');
    if (key === lastBounds) return;
    lastBounds = key;
    socket.emit('viewport:request', bounds);
  }, 150);
}

function setZoom(nextZoom, screenX = canvas.clientWidth / 2, screenY = canvas.clientHeight / 2) {
  const anchor = screenToWorld(screenX, screenY);
  camera.zoom = Math.max(0.004, Math.min(8, nextZoom));
  camera.x = anchor.x - (screenX - canvas.clientWidth / 2) / camera.zoom;
  camera.y = anchor.y - (screenY - canvas.clientHeight / 2) / camera.zoom;
  camera.x = Math.max(0, Math.min(WORLD_SIZE, camera.x));
  camera.y = Math.max(0, Math.min(WORLD_SIZE, camera.y));
  draw();
  requestViewport();
}

function addPixel(pixel) {
  if (!pixel || !Number.isFinite(Number(pixel.x)) || !Number.isFinite(Number(pixel.y))) return;
  pixels.set(`${pixel.x},${pixel.y}`, pixel);
}

function placeAt(screenX, screenY) {
  const point = screenToWorld(screenX, screenY);
  if (point.x < 0 || point.x >= WORLD_SIZE || point.y < 0 || point.y >= WORLD_SIZE) return;
  if (typeof isLandWorld === 'function' && !isLandWorld(point.x, point.y, WORLD_SIZE)) {
    toast('Burası su alanı. Yalnızca karaya piksel koyabilirsin.');
    return;
  }
  if (!isLoggedIn) {
    openAuth();
    toast('Piksel koymak için önce giriş yap.');
    return;
  }
  const cell = `${point.x},${point.y}`;
  if (cell === lastPencilCell && Date.now() - lastPencilSentAt < 70) return;
  lastPencilCell = cell; lastPencilSentAt = Date.now();
  socket.emit('pixel:place', { x: point.x, y: point.y, color: selectedColor });
}

function updateEnergyUI() {
  const current = Math.max(0, Math.min(1000, energy + Math.max(0, Date.now() - energyUpdatedAt) / 1000));
  const value = document.getElementById('energyValue');
  const fill = document.getElementById('energyFill');
  if (value) value.textContent = `${current.toFixed(1).replace('.0','')} / 1000`;
  if (fill) fill.style.width = `${current / 10}%`;
}
setInterval(updateEnergyUI, 200);

function setAvatar(imageId, letterId, source, name) {
  const image = document.getElementById(imageId);
  const letter = document.getElementById(letterId);
  if (source) {
    image.src = source;
    image.hidden = false;
    letter.hidden = true;
  } else {
    image.removeAttribute('src');
    image.hidden = true;
    letter.hidden = false;
    letter.textContent = (name || '?').charAt(0).toUpperCase();
  }
}

function makeActionButton(label, className, callback) {
  const button = document.createElement('button');
  button.textContent = label;
  if (className) button.className = className;
  button.addEventListener('click', callback);
  return button;
}

function setAccount(nextAccount) {
  account = nextAccount || null;
  isLoggedIn = Boolean(account);
  username = account?.username || '';
  document.getElementById('playerNameLabel').textContent = account?.nickname || username || 'Giriş yap';
  energy = Number(account?.energy ?? 1000); energyUpdatedAt = Number(account?.energyUpdatedAt || Date.now()); updateEnergyUI();
  setAvatar('topAvatar', 'topAvatarLetter', account?.avatar, username);
  document.getElementById('profileTitle').textContent = account?.nickname || username || 'PixelBaykal';
  document.getElementById('profileSubtitle').textContent = account?.bio || (account ? `@${username}` : 'Dünyada kendi izini bırak.');
  const bannerNode = document.getElementById('profileBannerPreview');
  if (bannerNode) { bannerNode.style.backgroundImage = account?.banner ? `url(\"${account.banner}\")` : ''; }
  if (document.getElementById('nicknameInput')) document.getElementById('nicknameInput').value = account?.nickname || username;
  if (document.getElementById('bioInput')) document.getElementById('bioInput').value = account?.bio || '';
  document.getElementById('profileUsername').textContent = account ? `@${username}` : '';
  document.getElementById('profileBannerPreview').style.backgroundImage = account?.banner ? `url(\"${account.banner}\")` : ''; 
  setAvatar('profileAvatarPreview', 'profileAvatarLetter', account?.avatar, username);

  const statsNode = document.getElementById('profileStats');
  statsNode.replaceChildren();
  if (account) {
    const pieces = [
      [Number(account.pixelsPlaced || 0).toLocaleString('tr-TR'), 'PİKSEL'],
      [String(account.level || (Math.floor(Number(account.pixelsPlaced || 0) / 100) + 1)), 'SEVİYE'],
      [account.role === 'admin' ? 'ADMIN' : 'OYUNCU', 'ROL']
    ];
    for (const [value, caption] of pieces) {
      const item = document.createElement('div');
      const strong = document.createElement('strong'); strong.textContent = value;
      const small = document.createElement('small'); small.textContent = caption;
      item.append(strong, small); statsNode.append(item);
    }
  }

  const actions = document.getElementById('profileActions');
  actions.replaceChildren();
  document.getElementById('avatarEdit').hidden = !account;
  document.getElementById('profileEditor').hidden = !account;
  if (account) {
    if (account.role === 'admin') actions.append(makeActionButton('Moderasyon paneli', '', () => { location.href = '/admin.html'; }));
    actions.append(makeActionButton('Çıkış yap', 'danger', logout));
  } else {
    actions.append(makeActionButton('Giriş yap / Hesap oluştur', '', () => { closeModal('profileModal'); openAuth(); }));
  }
}

function openAuth() {
  document.getElementById('authModal').classList.remove('hidden');
  document.getElementById('nameInput').focus({ preventScroll: true });
}
function closeModal(id) { document.getElementById(id).classList.add('hidden'); }
function setAuthMode(mode) {
  authMode = mode;
  document.getElementById('loginTab').classList.toggle('active', mode === 'login');
  document.getElementById('registerTab').classList.toggle('active', mode === 'register');
  document.getElementById('authSubmit').innerHTML = `${mode === 'login' ? 'Giriş yap' : 'Hesap oluştur'} <span>→</span>`;
  document.getElementById('passwordInput').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  document.getElementById('authError').textContent = '';
}

async function apiJson(url, options = {}) {
  let response;
  try {
    response = await fetch(url, { ...options, headers: { ...(options.headers || {}) } });
  } catch (_) {
    throw new Error('Sunucuya ulaşılamadı. Bağlantını kontrol edip tekrar dene.');
  }
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : {}; }
  catch (_) {
    const error = new Error(response.status === 502 || response.status === 503
      ? 'Sunucu şu anda yeniden bağlanıyor. Biraz bekleyip tekrar dene.'
      : 'Sunucudan beklenmeyen bir yanıt geldi. Sayfayı yenileyip tekrar dene.');
    error.status = response.status;
    throw error;
  }
  if (!response.ok) {
    const error = new Error(data.error || 'İşlem tamamlanamadı.');
    error.status = response.status;
    throw error;
  }
  return data;
}

async function restoreSession() {
  if (!savedToken || restoring) return;
  restoring = true;
  try {
    const data = await apiJson('/api/me', { headers: { Authorization: `Bearer ${savedToken}` } });
    setAccount(data.account);
    socket.auth = { token: savedToken };
    if (socket.connected) socket.emit('session:refresh');
  } catch (error) {
    if (error.status === 401) {
      localStorage.removeItem(tokenKey);
      savedToken = '';
      socket.auth = { token: '' };
      setAccount(null);
    } else {
      if (!restoreTimer) restoreTimer = setTimeout(() => { restoreTimer = null; restoreSession(); }, 7000);
    }
  } finally {
    restoring = false;
  }
}

document.getElementById('loginTab').addEventListener('click', () => setAuthMode('login'));
document.getElementById('registerTab').addEventListener('click', () => setAuthMode('register'));
document.getElementById('authForm').addEventListener('submit', async event => {
  event.preventDefault();
  const name = document.getElementById('nameInput').value.trim();
  const password = document.getElementById('passwordInput').value;
  const errorNode = document.getElementById('authError');
  const button = document.getElementById('authSubmit');
  errorNode.textContent = '';
  if (!name || !password) { errorNode.textContent = 'Kullanıcı adını ve şifreni gir.'; return; }
  button.disabled = true;
  button.textContent = 'İŞLENİYOR…';
  try {
    const data = await apiJson(authMode === 'login' ? '/api/login' : '/api/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: name, password })
    });
    savedToken = data.token;
    localStorage.setItem(tokenKey, savedToken);
    setAccount(data.account);
    socket.auth = { token: savedToken };
    if (socket.connected) socket.disconnect();
    socket.connect();
    document.getElementById('passwordInput').value = '';
    closeModal('authModal');
    toast(authMode === 'login' ? 'Tekrar hoş geldin!' : 'Hesabın oluşturuldu. Hoş geldin!');
  } catch (error) {
    errorNode.textContent = error.message;
  } finally {
    button.disabled = false;
    setAuthMode(authMode);
  }
});

async function logout() {
  try { await apiJson('/api/logout', { method: 'POST', headers: { Authorization: `Bearer ${savedToken}` } }); }
  catch (error) { toast(error.message); }
  localStorage.removeItem(tokenKey);
  savedToken = '';
  socket.auth = { token: '' };
  setAccount(null);
  if (socket.connected) socket.disconnect();
  socket.connect();
  closeModal('profileModal');
  toast('Çıkış yapıldı.');
}

document.getElementById('profileButton').addEventListener('click', () => document.getElementById('profileModal').classList.remove('hidden'));
document.getElementById('avatarInput').addEventListener('change', async event => {
  const file = event.target.files?.[0];
  if (!file) return;
  if (!isLoggedIn) { openAuth(); return; }
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) { toast('PNG, JPG veya WEBP türünde bir fotoğraf seç.'); event.target.value = ''; return; }
  try {
    const image = new Image();
    const objectUrl = URL.createObjectURL(file);
    await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = reject; image.src = objectUrl; });
    const size = Math.min(image.naturalWidth, image.naturalHeight);
    const sx = (image.naturalWidth - size) / 2;
    const sy = (image.naturalHeight - size) / 2;
    const preview = document.createElement('canvas');
    preview.width = 256; preview.height = 256;
    preview.getContext('2d').drawImage(image, sx, sy, size, size, 0, 0, 256, 256);
    URL.revokeObjectURL(objectUrl);
    const avatar = preview.toDataURL('image/webp', 0.74);
    const data = await apiJson('/api/profile/avatar', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${savedToken}` },
      body: JSON.stringify({ avatar })
    });
    setAccount(data.account);
    toast('Profil fotoğrafı güncellendi!');
  } catch (error) {
    toast(error.message || 'Fotoğraf yüklenemedi.');
  } finally { event.target.value = ''; }
});

document.getElementById('bannerInput').addEventListener('change', async event => {
  const file = event.target.files?.[0]; if (!file) return;
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) { toast('PNG, JPG veya WEBP seç.'); event.target.value=''; return; }
  try {
    const image = new Image(); const url = URL.createObjectURL(file);
    await new Promise((resolve,reject)=>{ image.onload=resolve; image.onerror=reject; image.src=url; });
    const preview = document.createElement('canvas'); preview.width=1200; preview.height=360;
    const scale=Math.max(1200/image.naturalWidth,360/image.naturalHeight);
    const w=image.naturalWidth*scale,h=image.naturalHeight*scale;
    preview.getContext('2d').drawImage(image,(1200-w)/2,(360-h)/2,w,h); URL.revokeObjectURL(url);
    const banner=preview.toDataURL('image/webp',0.72);
    const data=await apiJson('/api/profile',{method:'PUT',headers:{'Content-Type':'application/json',Authorization:`Bearer ${savedToken}`},body:JSON.stringify({nickname:account?.nickname||username,bio:account?.bio||'',banner})});
    setAccount(data.account); toast('Profil bannerı güncellendi!');
  } catch(error){ toast(error.message); } finally { event.target.value=''; }
});
document.getElementById('profileEditor').addEventListener('submit', async event => {
  event.preventDefault(); if (!isLoggedIn) return;
  const nickname=document.getElementById('nicknameInput').value.trim();
  const bio=document.getElementById('bioInput').value.trim();
  try {
    const data=await apiJson('/api/profile',{method:'PUT',headers:{'Content-Type':'application/json',Authorization:`Bearer ${savedToken}`},body:JSON.stringify({nickname,bio,banner:account?.banner||''})});
    setAccount(data.account); toast('Profilin güncellendi!');
  } catch(error){ toast(error.message); }
});

function togglePanel(id) {
  const element = document.getElementById(id);
  const shouldOpen = !element.classList.contains('open');
  document.querySelectorAll('.floating-panel').forEach(panel => panel.classList.remove('open'));
  if (shouldOpen) element.classList.add('open');
  chatOpen = id === 'chatPanel' && shouldOpen;
  if (chatOpen) {
    chatUnread = 0;
    document.getElementById('chatUnread').hidden = true;
    document.getElementById('chatInput').focus({ preventScroll: true });
  }
  document.getElementById('paletteToggle').classList.toggle('active', id === 'palettePanel' && shouldOpen);
  document.getElementById('chatToggle').classList.toggle('active', id === 'chatPanel' && shouldOpen);
  document.getElementById('leaderToggle').classList.toggle('active', id === 'leaderPanel' && shouldOpen);
}
document.getElementById('paletteToggle').addEventListener('click', () => togglePanel('palettePanel'));
document.getElementById('chatToggle').addEventListener('click', () => togglePanel('chatPanel'));
document.getElementById('leaderToggle').addEventListener('click', () => togglePanel('leaderPanel'));
document.getElementById('pencilToggle').addEventListener('click', () => { pencilMode = !pencilMode; document.getElementById('pencilToggle').classList.toggle('active', pencilMode); document.getElementById('mapHint').textContent = pencilMode ? 'Kalem açık · Sürükleyerek çiz' : 'Renk seç · Karaya dokun'; toast(pencilMode ? 'Kalem modu açıldı' : 'Kalem modu kapatıldı'); });
document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => {
  document.getElementById(button.dataset.close).classList.remove('open');
  if (button.dataset.close === 'chatPanel') { chatOpen = false; document.getElementById('chatToggle').classList.remove('active'); }
  if (button.dataset.close === 'palettePanel') document.getElementById('paletteToggle').classList.remove('active');
  if (button.dataset.close === 'leaderPanel') document.getElementById('leaderToggle').classList.remove('active');
}));

COLORS.forEach(color => {
  const button = document.createElement('button');
  button.className = 'swatch' + (color === selectedColor ? ' selected' : '');
  button.style.background = color;
  button.title = color;
  button.setAttribute('aria-label', `${color} rengini seç`);
  button.addEventListener('click', () => {
    selectedColor = color;
    document.querySelectorAll('.swatch').forEach(item => item.classList.toggle('selected', item === button));
    document.getElementById('selectedColor').style.background = color;
    document.getElementById('dockColor').style.background = color;
    document.getElementById('selectedHex').textContent = color;
  });
  document.getElementById('palette').append(button);
});
document.getElementById('selectedColor').style.background = selectedColor;
document.getElementById('dockColor').style.background = selectedColor;

function addChatMessage(message) {
  const root = document.getElementById('chatMessages');
  const line = document.createElement('div'); line.className = 'chat-line';
  let avatar;
  if (message.avatar) {
    avatar = document.createElement('img'); avatar.src = message.avatar; avatar.alt = ''; avatar.className = 'chat-avatar';
  } else {
    avatar = document.createElement('span'); avatar.className = 'chat-avatar'; avatar.textContent = (message.name || '?').charAt(0).toUpperCase();
  }
  const body = document.createElement('div'); body.className = 'chat-body';
  const meta = document.createElement('div'); meta.className = 'chat-meta';
  const name = document.createElement('strong'); name.textContent = message.name || 'Oyuncu';
  const time = document.createElement('time');
  time.textContent = new Date(message.time || Date.now()).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' });
  meta.append(name, time);
  const textNode = document.createElement('p'); textNode.textContent = message.message || '';
  body.append(meta, textNode); line.append(avatar, body); root.append(line);
  while (root.children.length > 150) root.removeChild(root.firstChild);
  root.scrollTop = root.scrollHeight;
  if (!chatOpen && message.accountId !== account?.id) {
    chatUnread++;
    const badge = document.getElementById('chatUnread'); badge.hidden = false;
  }
}

document.getElementById('chatForm').addEventListener('submit', event => {
  event.preventDefault();
  const input = document.getElementById('chatInput');
  const message = input.value.trim();
  if (!message) return;
  if (!isLoggedIn) { openAuth(); toast('Sohbet için giriş yapmalısın.'); return; }
  socket.emit('chat:send', message);
  input.value = '';
});

function updateLeaderboard(items) {
  const root = document.getElementById('leaderboard');
  root.replaceChildren();
  if (!items || !items.length) {
    const empty = document.createElement('div'); empty.className = 'system-message'; empty.textContent = 'İlk pikselleri yerleştir, liderlik tablosuna gir!'; root.append(empty); return;
  }
  items.forEach((item, index) => {
    const row = document.createElement('div'); row.className = 'leader-row';
    const rank = document.createElement('span'); rank.className = 'leader-rank'; rank.textContent = String(index + 1).padStart(2, '0');
    const avatar = document.createElement('span'); avatar.className = 'leader-avatar'; avatar.textContent = (item.name || '?').charAt(0).toUpperCase();
    const name = document.createElement('span'); name.className = 'leader-name'; name.textContent = item.name;
    const score = document.createElement('strong'); score.className = 'leader-score'; score.textContent = Number(item.count || 0).toLocaleString('tr-TR');
    row.append(rank, avatar, name, score); root.append(row);
  });
}

function pointerDistance(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
canvas.addEventListener('pointerdown', event => {
  canvas.setPointerCapture(event.pointerId);
  pointerMap.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (pointerMap.size === 1) {
    panState = { id: event.pointerId, startX: event.clientX, startY: event.clientY, lastX: event.clientX, lastY: event.clientY, moved: false };
    pinchState = null;
    if (pencilMode) { const r=canvas.getBoundingClientRect(); placeAt(event.clientX-r.left,event.clientY-r.top); }
  } else if (pointerMap.size === 2) {
    const points = [...pointerMap.values()];
    const rect = canvas.getBoundingClientRect();
    const centerX = (points[0].x + points[1].x) / 2 - rect.left;
    const centerY = (points[0].y + points[1].y) / 2 - rect.top;
    pinchState = { distance: Math.max(1, pointerDistance(points[0], points[1])), zoom: camera.zoom, anchor: screenToWorld(centerX, centerY), moved: true };
    panState = null;
  }
});
canvas.addEventListener('pointermove', event => {
  if (!pointerMap.has(event.pointerId)) return;
  pointerMap.set(event.pointerId, { x: event.clientX, y: event.clientY });
  if (pointerMap.size >= 2 && pinchState) {
    const points = [...pointerMap.values()].slice(0, 2);
    const rect = canvas.getBoundingClientRect();
    const centerX = (points[0].x + points[1].x) / 2 - rect.left;
    const centerY = (points[0].y + points[1].y) / 2 - rect.top;
    const distance = Math.max(1, pointerDistance(points[0], points[1]));
    camera.zoom = Math.max(0.004, Math.min(8, pinchState.zoom * distance / pinchState.distance));
    camera.x = pinchState.anchor.x - (centerX - canvas.clientWidth / 2) / camera.zoom;
    camera.y = pinchState.anchor.y - (centerY - canvas.clientHeight / 2) / camera.zoom;
    camera.x = Math.max(0, Math.min(WORLD_SIZE, camera.x));
    camera.y = Math.max(0, Math.min(WORLD_SIZE, camera.y));
    draw(); requestViewport();
    return;
  }
  if (!panState || panState.id !== event.pointerId) return;
  if (pencilMode) { const r=canvas.getBoundingClientRect(); if (Math.abs(event.clientX-panState.lastX)+Math.abs(event.clientY-panState.lastY)>3) placeAt(event.clientX-r.left,event.clientY-r.top); panState.lastX=event.clientX; panState.lastY=event.clientY; return; }
  const dx = event.clientX - panState.lastX;
  const dy = event.clientY - panState.lastY;
  if (Math.abs(event.clientX - panState.startX) + Math.abs(event.clientY - panState.startY) > 5) panState.moved = true;
  if (panState.moved) {
    camera.x -= dx / camera.zoom;
    camera.y -= dy / camera.zoom;
    camera.x = Math.max(0, Math.min(WORLD_SIZE, camera.x));
    camera.y = Math.max(0, Math.min(WORLD_SIZE, camera.y));
    draw(); requestViewport();
  }
  panState.lastX = event.clientX; panState.lastY = event.clientY;
});
canvas.addEventListener('pointerup', event => {
  const wasTap = pointerMap.size === 1 && panState && panState.id === event.pointerId && !panState.moved;
  const rect = canvas.getBoundingClientRect();
  pointerMap.delete(event.pointerId);
  if (wasTap && !pencilMode) placeAt(event.clientX - rect.left, event.clientY - rect.top);
  if (pointerMap.size === 1) {
    const [id, point] = [...pointerMap.entries()][0];
    panState = { id, startX: point.x, startY: point.y, lastX: point.x, lastY: point.y, moved: true };
    pinchState = null;
  } else if (pointerMap.size === 0) {
    panState = null; pinchState = null;
  }
});
canvas.addEventListener('pointercancel', event => {
  pointerMap.delete(event.pointerId);
  if (pointerMap.size < 2) pinchState = null;
  if (pointerMap.size === 0) panState = null;
});
canvas.addEventListener('wheel', event => {
  event.preventDefault();
  const rect = canvas.getBoundingClientRect();
  setZoom(camera.zoom * (event.deltaY < 0 ? 1.22 : 0.82), event.clientX - rect.left, event.clientY - rect.top);
}, { passive: false });

document.getElementById('zoomIn').addEventListener('click', () => setZoom(camera.zoom * 1.4));
document.getElementById('zoomOut').addEventListener('click', () => setZoom(camera.zoom / 1.4));
document.getElementById('centerMap').addEventListener('click', () => {
  camera = { x: WORLD_SIZE / 2, y: WORLD_SIZE / 2, zoom: Math.min(canvas.clientWidth / WORLD_SIZE, canvas.clientHeight / WORLD_SIZE) * 0.96 };
  lastBounds = ''; draw(); requestViewport();
});

document.querySelectorAll('.modal-close').forEach(button => button.addEventListener('click', () => closeModal(button.closest('.modal').id)));
document.querySelectorAll('.modal').forEach(modal => modal.addEventListener('click', event => { if (event.target === modal) closeModal(modal.id); }));

socket.on('world:init', data => {
  pixels.clear();
  document.getElementById('pixelCount').textContent = Number(data.totalPixels || 0).toLocaleString('tr-TR');
});
socket.on('world:overview', list => { (list || []).forEach(addPixel); draw(); });
socket.on('viewport:data', data => { (data.pixels || []).forEach(addPixel); draw(); });
socket.on('pixel:placed', pixel => { addPixel(pixel); draw(); });
socket.on('pixel:removed', point => { pixels.delete(`${point.x},${point.y}`); draw(); });
socket.on('pixel:accepted', data => {
  energy = Number(data.energy ?? Math.max(0, energy - 0.5)); energyUpdatedAt = Number(data.energyUpdatedAt || Date.now()); updateEnergyUI();
});
socket.on('pixel:rejected', data => {
  if (Number.isFinite(Number(data.energy))) { energy = Number(data.energy); energyUpdatedAt = Date.now(); updateEnergyUI(); }
  if (data.reason === 'auth') openAuth();
  toast(data.message || 'Piksel yerleştirilemedi.');
});
socket.on('world:stats', data => {
  document.getElementById('onlineCount').textContent = Number(data.onlinePlayers || 0).toLocaleString('tr-TR');
  document.getElementById('pixelCount').textContent = Number(data.totalPixels || 0).toLocaleString('tr-TR');
  updateLeaderboard(data.leaderboard || []);
});
socket.on('chat:history', list => {
  const root = document.getElementById('chatMessages');
  root.replaceChildren();
  (list || []).forEach(addChatMessage);
  chatUnread = 0;
  document.getElementById('chatUnread').hidden = true;
});
socket.on('chat:message', addChatMessage);
socket.on('chat:error', data => toast(data.message || 'Mesaj gönderilemedi.'));
socket.on('auth:ready', setAccount);
socket.on('energy:update', data => { energy = Number(data.energy || 0); energyUpdatedAt = Number(data.energyUpdatedAt || Date.now()); updateEnergyUI(); });
socket.on('report:received', () => toast('Bildirim moderasyon kuyruğuna gönderildi.'));
socket.on('action:error', data => toast(data.message || 'İşlem tamamlanamadı.'));
socket.on('storage:status', data => {
  document.getElementById('serverDot').classList.toggle('offline', !data.ready);
});
socket.on('storage:ready', () => {
  document.getElementById('serverDot').classList.remove('offline');
  if (savedToken) restoreSession();
});
socket.on('connect', () => {
  document.getElementById('serverDot').classList.remove('offline');
  lastBounds = '';
  requestViewport();
});
socket.on('disconnect', () => document.getElementById('serverDot').classList.add('offline'));
socket.on('connect_error', () => {
  document.getElementById('serverDot').classList.add('offline');
  if (Date.now() - lastConnectionToast > 12000) {
    toast('Sunucuya yeniden bağlanılıyor…');
    lastConnectionToast = Date.now();
  }
});

if (savedToken) restoreSession();
resize();
window.addEventListener('keydown', event => {
  if (event.target && ['INPUT', 'TEXTAREA'].includes(event.target.tagName)) return;
  if (event.key === '+' || event.key === '=') setZoom(camera.zoom * 1.2);
  if (event.key === '-') setZoom(camera.zoom / 1.2);
  if (event.key === 'Escape') {
    document.querySelectorAll('.floating-panel.open').forEach(panel => panel.classList.remove('open'));
    document.querySelectorAll('.modal').forEach(modal => modal.classList.add('hidden'));
  }
});
