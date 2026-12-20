'use strict';

const tokenKey = 'pixel-token';
let savedToken = localStorage.getItem(tokenKey) || '';
const socket = io({ auth: { token: savedToken }, reconnection: true, reconnectionAttempts: Infinity, reconnectionDelay: 1200, reconnectionDelayMax: 10000 });
const canvas = document.getElementById('world');
const ctx = canvas.getContext('2d', { alpha: false });
const WORLD_SIZE = 65536;
const isLandWorld = window.PIXELBAYKAL_IS_LAND;
const isLandWorldCell = window.PIXELBAYKAL_IS_LAND_CELL || isLandWorld;
const COLORS = [
  '#FFFFFF','#E4E4E4','#888888','#222222','#FFA7D1','#E50000',
  '#E59500','#A06A42','#E5D900','#94E044','#02BE01','#00D3DD',
  '#0083C7','#0000EA','#CF6EE4','#820080','#FFB6A2','#FF6B6B',
  '#B84A00','#7A3E1D','#B8E986','#00A86B','#65D9E8','#5B9BD5',
  '#6A5ACD','#C8A2C8','#F4C2C2','#F5F5DC','#708090','#111827'
];

let selectedColor = COLORS[0];
let pixels = new Map();
// Spatial index: draw only pixels in visible 256x256 world chunks.
const PIXEL_CHUNK_SIZE = 256;
// 7.17.12: turn off the old grid outline once; it can still be enabled in Settings.
if (localStorage.getItem('pixel-grid-outline-version') !== '7.17.13') {
  localStorage.setItem('pixel-grid-outline', 'off');
  localStorage.setItem('pixel-grid-outline-version', '7.17.13');
}

const pixelChunks = new Map();
let showPixelOutlines = localStorage.getItem('pixel-grid-outline') === 'on';
let drawQueued = false;
// Cached canvas background state; required before the first drawFrame().
let cachedBackground = null;
let cachedBackgroundKey = '';
// Optimistic local pixels are rendered immediately, before the database write completes.
const pendingOptimistic = new Map();
let camera = { x: WORLD_SIZE / 2, y: WORLD_SIZE / 2, zoom: 0 };
let isLoggedIn = false;
let username = '';
let account = null;
let authMode = 'login';
let chatOpen = false;
let chatUnread = 0;
let energy = 500;
let energyUpdatedAt = Date.now();
let pencilMode = false;
let brushSize = 1;
let landOnlyPaint = localStorage.getItem('pixel-land-only') === 'on';
let featureData={templates:[],clans:[],posts:[],clan:null};
let featureDataLoadedAt=0;
let activeTemplate=null, templateImage=null, templatePixelData=null, templateMode=false;
let templatePaletteMatch = localStorage.getItem('pixel-template-palette') !== 'off';
let templateDrag=null, templateMoveMode=false, templateAdjustPinch=null;
let templateOverlayVisible=localStorage.getItem('pixel-template-overlay')!=='off';
let replyToId = null;
let drawCancelled = false;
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
let pendingPaints = new Map();
let activeProfileTab = 'templates';
let rbMode = false;
let rbSelection = null;
let rbSubmitting = false;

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

// High-detail coast tiles are rendered off the UI thread. This prevents
// Path2D rasterization from blocking pinch-zoom and pan gestures on phones.
const landTileCache = new Map();
const pendingLandTiles = new Set();
const LAND_TILE_CELLS = 256;
const LAND_TILE_CACHE_LIMIT = 40;
const LAND_OVERVIEW_ZOOM = 0.05;
const LAND_OVERVIEW_IMAGE = new Image();
LAND_OVERVIEW_IMAGE.decoding = 'async';
LAND_OVERVIEW_IMAGE.src = '/land-overview.png?v=7.17.14';
LAND_OVERVIEW_IMAGE.addEventListener('load', () => draw());
let landTileRequestTimer = null;
let queuedLandTiles = new Map();
let landTileWorker = null;
try {
  if (typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined') {
    landTileWorker = new Worker('/land-worker.js?v=7.17.14');
    landTileWorker.onmessage = event => {
      const message = event.data || {};
      if (message.key) pendingLandTiles.delete(message.key);
      if (message.type === 'tile-error') {
        landTileWorker?.terminate();
        landTileWorker = null;
        pendingLandTiles.clear();
        return;
      }
      if (message.type !== 'tile' || !message.bitmap) return;
      const previous = landTileCache.get(message.key);
      if (previous && typeof previous.close === 'function') previous.close();
      landTileCache.delete(message.key);
      landTileCache.set(message.key, message.bitmap);
      while (landTileCache.size > LAND_TILE_CACHE_LIMIT) {
        const oldestKey = landTileCache.keys().next().value;
        const oldest = landTileCache.get(oldestKey);
        if (oldest && typeof oldest.close === 'function') oldest.close();
        landTileCache.delete(oldestKey);
      }
      draw();
    };
    landTileWorker.onerror = () => {
      landTileWorker.terminate();
      landTileWorker = null;
      pendingLandTiles.clear();
    };
  }
} catch (_) {
  landTileWorker = null;
}

function scheduleLandTileRequests(missingTiles) {
  clearTimeout(landTileRequestTimer);
  queuedLandTiles = new Map(missingTiles.map(tile => [tile.key, tile]));
  if (!landTileWorker || !queuedLandTiles.size) return;
  landTileRequestTimer = setTimeout(() => {
    if (!landTileWorker) return;
    const batch = [...queuedLandTiles.values()];
    queuedLandTiles.clear();
    for (const tile of batch) {
      if (landTileCache.has(tile.key) || pendingLandTiles.has(tile.key)) continue;
      pendingLandTiles.add(tile.key);
      landTileWorker.postMessage(tile);
    }
  }, 90);
}

function resize() {
  const dpr = Math.min(window.devicePixelRatio || 1, 1.25);
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (!camera.zoom) {
    camera.zoom = Math.min(width / WORLD_SIZE, height / WORLD_SIZE) * 0.92;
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
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => { drawQueued = false; drawFrame(); });
}

function drawFrame() {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height || !camera.zoom) return;

  // Always draw in CSS-pixel coordinates while respecting the device pixel ratio.
  // Previously draw() reset the transform to 1x after resize(), leaving the
  // right/bottom part of high-DPI mobile canvases black.
  const dpr = canvas.width / width || 1;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const winterTheme = false;
  const backgroundKey = `${winterTheme ? 'winter' : 'standard'}:${width}:${height}`;
  if (cachedBackgroundKey !== backgroundKey) {
    cachedBackgroundKey = backgroundKey;
    if (winterTheme) {
      const gradient = ctx.createLinearGradient(0, 0, width, height);
      gradient.addColorStop(0, '#123851');
      gradient.addColorStop(0.38, '#0c2a45');
      gradient.addColorStop(0.72, '#091e37');
      gradient.addColorStop(1, '#061528');
      cachedBackground = gradient;
    } else {
      cachedBackground = '#9ce7e2';
    }
  }
  ctx.fillStyle = cachedBackground;
  ctx.fillRect(0, 0, width, height);

  const leftWorld = camera.x - width / (2 * camera.zoom);
  const topWorld = camera.y - height / (2 * camera.zoom);
  const rightWorld = camera.x + width / (2 * camera.zoom);
  const bottomWorld = camera.y + height / (2 * camera.zoom);
  const overviewX = width / 2 - camera.x * camera.zoom;
  const overviewY = height / 2 - camera.y * camera.zoom;
  const overviewSize = WORLD_SIZE * camera.zoom;
  const canUseOverview = LAND_OVERVIEW_IMAGE.complete && LAND_OVERVIEW_IMAGE.naturalWidth > 0;

  if (camera.zoom < LAND_OVERVIEW_ZOOM) {
    // At world scale a compact pre-rasterized map avoids thousands of vector
    // path operations; its pixels remain opaque on land and transparent at sea.
    if (canUseOverview) {
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(LAND_OVERVIEW_IMAGE, overviewX, overviewY, overviewSize, overviewSize);
    }
  } else {
    const cellWorld = camera.zoom >= 1 ? 1 : Math.pow(2, Math.max(0, Math.floor(Math.log2(1 / camera.zoom))));
    const cellScreen = cellWorld * camera.zoom;
    const tileWorldSize = LAND_TILE_CELLS * cellWorld;
    const minTileX = Math.max(0, Math.floor(leftWorld / tileWorldSize));
    const minTileY = Math.max(0, Math.floor(topWorld / tileWorldSize));
    const maxTileX = Math.min(Math.ceil(WORLD_SIZE / tileWorldSize) - 1, Math.floor(rightWorld / tileWorldSize));
    const maxTileY = Math.min(Math.ceil(WORLD_SIZE / tileWorldSize) - 1, Math.floor(bottomWorld / tileWorldSize));
    const missingTiles = [];
    ctx.imageSmoothingEnabled = false;

    for (let ty = minTileY; ty <= maxTileY; ty++) {
      for (let tx = minTileX; tx <= maxTileX; tx++) {
        const key = `standard:${cellWorld}:${tx}:${ty}`;
        const tileScreenX = (tx * tileWorldSize - camera.x) * camera.zoom + width / 2;
        const tileScreenY = (ty * tileWorldSize - camera.y) * camera.zoom + height / 2;
        const tileScreenSize = LAND_TILE_CELLS * cellScreen;
        const tile = landTileCache.get(key);
        if (tile) {
          landTileCache.delete(key);
          landTileCache.set(key, tile);
          ctx.drawImage(tile, tileScreenX, tileScreenY, tileScreenSize, tileScreenSize);
        } else {
          // Show the small overview raster only inside missing tiles while the
          // worker prepares sharp, zoom-level coastline tiles asynchronously.
          if (canUseOverview) {
            ctx.save();
            ctx.beginPath();
            ctx.rect(tileScreenX, tileScreenY, tileScreenSize, tileScreenSize);
            ctx.clip();
            ctx.drawImage(LAND_OVERVIEW_IMAGE, overviewX, overviewY, overviewSize, overviewSize);
            ctx.restore();
          }
          missingTiles.push({ type: 'tile', key, tx, ty, cellWorld, tileCells: LAND_TILE_CELLS });
        }
      }
    }
    scheduleLandTileRequests(missingTiles);
  }

  // Render every already-loaded pixel at every zoom level. Zooming out must
  // never delete or hide the pixel data; sub-pixel cells naturally merge on screen.
  // Iterate only loaded chunks and paint in screen space so adjacent colored
  // cells share identical rounded edges instead of showing anti-aliased seams.
  const pixelMinX = Math.max(0, Math.floor(leftWorld) - 1);
  const pixelMinY = Math.max(0, Math.floor(topWorld) - 1);
  const pixelMaxX = Math.min(WORLD_SIZE - 1, Math.ceil(rightWorld) + 1);
  const pixelMaxY = Math.min(WORLD_SIZE - 1, Math.ceil(bottomWorld) + 1);
  const minCX = Math.floor(pixelMinX / PIXEL_CHUNK_SIZE);
  const maxCX = Math.floor(pixelMaxX / PIXEL_CHUNK_SIZE);
  const minCY = Math.floor(pixelMinY / PIXEL_CHUNK_SIZE);
  const maxCY = Math.floor(pixelMaxY / PIXEL_CHUNK_SIZE);
  if (camera.zoom < 1) {
    // Sub-pixel world cells are composited into fixed 1-CSS-pixel screen bins.
    // This preserves the visual density of placed pixels while preventing them
    // from flickering/disappearing or being artificially enlarged while zooming out.
    const bins = new Map();
    for (const [chunkId, bucket] of pixelChunks) {
      const split = chunkId.indexOf(':');
      const cx = Number(chunkId.slice(0, split));
      const cy = Number(chunkId.slice(split + 1));
      if (cx < minCX || cx > maxCX || cy < minCY || cy > maxCY) continue;
      for (const pixel of bucket.values()) {
        if (pixel.x < pixelMinX || pixel.x > pixelMaxX || pixel.y < pixelMinY || pixel.y > pixelMaxY) continue;
        const sx = Math.floor((pixel.x - camera.x) * camera.zoom + width / 2);
        const sy = Math.floor((pixel.y - camera.y) * camera.zoom + height / 2);
        if (sx < 0 || sy < 0 || sx >= width || sy >= height) continue;
        const key = sy * Math.ceil(width) + sx;
        let bin = bins.get(key);
        if (!bin) { bin = { x: sx, y: sy, colors: new Map() }; bins.set(key, bin); }
        bin.colors.set(pixel.color, (bin.colors.get(pixel.color) || 0) + 1);
      }
    }
    for (const bin of bins.values()) {
      let color = '#ffffff', count = -1;
      for (const [candidate, n] of bin.colors) if (n > count) { color = candidate; count = n; }
      ctx.fillStyle = color;
      ctx.fillRect(bin.x, bin.y, 1, 1);
    }
  } else {
    for (const [chunkId, bucket] of pixelChunks) {
      const split = chunkId.indexOf(':');
      const cx = Number(chunkId.slice(0, split));
      const cy = Number(chunkId.slice(split + 1));
      if (cx < minCX || cx > maxCX || cy < minCY || cy > maxCY) continue;
      for (const pixel of bucket.values()) {
        if (pixel.x < pixelMinX || pixel.x > pixelMaxX || pixel.y < pixelMinY || pixel.y > pixelMaxY) continue;
        const sx0 = Math.floor((pixel.x - camera.x) * camera.zoom + width / 2);
        const sy0 = Math.floor((pixel.y - camera.y) * camera.zoom + height / 2);
        const sx1 = Math.ceil((pixel.x + 1 - camera.x) * camera.zoom + width / 2);
        const sy1 = Math.ceil((pixel.y + 1 - camera.y) * camera.zoom + height / 2);
        if (sx1 <= sx0 || sy1 <= sy0) continue;
        ctx.fillStyle = pixel.color;
        ctx.fillRect(sx0, sy0, sx1 - sx0, sy1 - sy0);
        if (showPixelOutlines && sx1 - sx0 > 2 && sy1 - sy0 > 2) {
          ctx.strokeStyle = 'rgba(20,35,48,.28)'; ctx.lineWidth = 0.65;
          ctx.strokeRect(sx0 + 0.3, sy0 + 0.3, sx1 - sx0 - 0.6, sy1 - sy0 - 0.6);
        }
      }
    }
  }

  if(activeTemplate && templateImage?.complete && templateOverlayVisible){
    ctx.save(); ctx.translate(width/2-camera.x*camera.zoom,height/2-camera.y*camera.zoom); ctx.scale(camera.zoom,camera.zoom); ctx.globalAlpha=templateMoveMode?0.92:0.88; ctx.imageSmoothingEnabled=false; ctx.drawImage(templateImage,activeTemplate.x,activeTemplate.y,activeTemplate.width,activeTemplate.height);
    if(templateMoveMode){ctx.globalAlpha=1;ctx.strokeStyle='#ffffff';ctx.lineWidth=Math.max(1,2/camera.zoom);ctx.setLineDash([5/camera.zoom,4/camera.zoom]);ctx.strokeRect(activeTemplate.x,activeTemplate.y,activeTemplate.width,activeTemplate.height);}
    ctx.restore();
  }

  if (rbSelection) {
    const a=worldToScreen(rbSelection.x1,rbSelection.y1),b=worldToScreen(rbSelection.x2+1,rbSelection.y2+1);
    const sx=Math.min(a.x,b.x),sy=Math.min(a.y,b.y),sw=Math.abs(b.x-a.x),sh=Math.abs(b.y-a.y);
    ctx.save();ctx.fillStyle='rgba(220,45,45,.20)';ctx.strokeStyle='#d92f2f';ctx.lineWidth=2;ctx.setLineDash([7,4]);ctx.fillRect(sx,sy,sw,sh);ctx.strokeRect(sx,sy,sw,sh);ctx.restore();
  }

  const center = screenToWorld(width / 2, height / 2);
  document.getElementById('coordinates').textContent = `X: ${Math.floor(center.x)} · Y: ${Math.floor(center.y)}`;
}
function prunePixelCache(bounds) {
  const padChunks = 5;
  const minCX = Math.max(0, Math.floor(bounds.minX / PIXEL_CHUNK_SIZE) - padChunks);
  const maxCX = Math.floor(bounds.maxX / PIXEL_CHUNK_SIZE) + padChunks;
  const minCY = Math.max(0, Math.floor(bounds.minY / PIXEL_CHUNK_SIZE) - padChunks);
  const maxCY = Math.floor(bounds.maxY / PIXEL_CHUNK_SIZE) + padChunks;
  for (const [chunkId, bucket] of pixelChunks) {
    const split = chunkId.indexOf(':');
    const cx = Number(chunkId.slice(0, split));
    const cy = Number(chunkId.slice(split + 1));
    if (cx >= minCX && cx <= maxCX && cy >= minCY && cy <= maxCY) continue;
    let hasPendingPaint = false;
    for (const key of bucket.keys()) if (pendingOptimistic.has(key)) { hasPendingPaint = true; break; }
    if (hasPendingPaint) continue;
    for (const key of bucket.keys()) pixels.delete(key);
    pixelChunks.delete(chunkId);
  }
}

function requestViewport() {
  clearTimeout(viewTimer);
  viewTimer = setTimeout(() => {
    if (!socket.connected || camera.zoom < 0.18) return;
    const bounds = visibleBounds();
    const key = [
      Math.floor(bounds.minX / PIXEL_CHUNK_SIZE), Math.floor(bounds.minY / PIXEL_CHUNK_SIZE),
      Math.floor(bounds.maxX / PIXEL_CHUNK_SIZE), Math.floor(bounds.maxY / PIXEL_CHUNK_SIZE)
    ].join(':');
    if (key === lastBounds) return;
    lastBounds = key;
    prunePixelCache(bounds);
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
  const key = `${pixel.x},${pixel.y}`;
  pendingOptimistic.delete(key);
  pixels.set(key, pixel);
  const chunkKey = `${Math.floor(pixel.x / PIXEL_CHUNK_SIZE)}:${Math.floor(pixel.y / PIXEL_CHUNK_SIZE)}`;
  let bucket = pixelChunks.get(chunkKey);
  if (!bucket) pixelChunks.set(chunkKey, bucket = new Map());
  bucket.set(key, pixel);
}
function removePixel(x, y) {
  const key = `${x},${y}`;
  pixels.delete(key);
  const chunkKey = `${Math.floor(x / PIXEL_CHUNK_SIZE)}:${Math.floor(y / PIXEL_CHUNK_SIZE)}`;
  const bucket = pixelChunks.get(chunkKey);
  if (bucket) { bucket.delete(key); if (!bucket.size) pixelChunks.delete(chunkKey); }
}

function placeAt(screenX, screenY) {
  const point = screenToWorld(screenX, screenY);
  if (point.x < 0 || point.x >= WORLD_SIZE || point.y < 0 || point.y >= WORLD_SIZE) return;
  if (!isLoggedIn) {
    openAuth();
    toast('Piksel koymak için önce giriş yap.');
    return;
  }
  const cell = `${point.x},${point.y}`;
  if (cell === lastPencilCell && Date.now() - lastPencilSentAt < 25) return;
  lastPencilCell = cell; lastPencilSentAt = Date.now();
  let color=selectedColor;
  if(templateMode && activeTemplate && templateImage?.complete){
    const ix=Math.floor((point.x-activeTemplate.x)/activeTemplate.width*templateImage.naturalWidth);
    const iy=Math.floor((point.y-activeTemplate.y)/activeTemplate.height*templateImage.naturalHeight);
    if(ix<0||iy<0||ix>=templateImage.naturalWidth||iy>=templateImage.naturalHeight){toast('Şablonun dışına çıktın.');return;}
    if (!templatePixelData) cacheTemplatePixels();
    if (!templatePixelData) return;
    const offset=(iy*templateImage.naturalWidth+ix)*4; const d=templatePixelData;
    if(d[offset+3]<20)return;color='#'+[d[offset],d[offset+1],d[offset+2]].map(v=>v.toString(16).padStart(2,'0')).join('');
  }
  // Paint locally on the same interaction frame. The server remains authoritative,
  // but the player should never wait for PostgreSQL before seeing the brush stroke.
  const half = Math.floor(brushSize / 2);
  const now = Date.now();
  const requestId = `${now.toString(36)}-${Math.random().toString(36).slice(2,9)}`;
  const keys = [];
  const previousPixels = {};
  let newPixels = 0;
  for (let dy = -half; dy <= half; dy++) {
    for (let dx = -half; dx <= half; dx++) {
      const x = point.x + dx, y = point.y + dy;
      if (x < 0 || y < 0 || x >= WORLD_SIZE || y >= WORLD_SIZE) continue;
      if (landOnlyPaint && !isLandWorldCell(x, y, WORLD_SIZE)) continue;
      const key = `${x},${y}`;
      const previous = pixels.get(key) || null;
      // Empty map cells are not pixels. White is the map's empty-land color,
      // so don't let a white brush manufacture invisible pixels on them.
      if (!previous && color.toLowerCase() === '#ffffff') continue;
      // Repainting a cell with its current color is a no-op.
      if (previous && String(previous.color).toLowerCase() === color.toLowerCase()) continue;
      previousPixels[key] = previous;
      if (!previous) newPixels++;
      const optimistic = { x, y, color, by: username || 'Sen', optimistic: true, requestId, at: now };
      pendingOptimistic.set(key, optimistic);
      addPixel(optimistic);
      keys.push(key);
    }
  }
  if (!keys.length) { toast(color.toLowerCase() === '#ffffff' ? 'Boş alana beyaz piksel koyamazsın; aynı renk de yeniden boyanmaz.' : (landOnlyPaint ? 'Fırçanın altında boyanabilir kara yok veya pikseller zaten aynı renkte.' : 'Boyanabilir yeni alan bulunamadı.')); return; }
  pendingPaints.set(requestId, { keys, previousPixels, count: keys.length, newPixels });
  if (account && keys.length) {
    account.pixelsPlaced = Number(account.pixelsPlaced || 0) + keys.length;
    account.level = Math.floor(account.pixelsPlaced / 100) + 1;
    updateBrushOptions();
    const stat = document.getElementById('profileStats');
    if (stat && !document.getElementById('profileFeatureContent')?.hidden) stat.querySelectorAll('strong')[0]?.replaceChildren(document.createTextNode(account.pixelsPlaced.toLocaleString('tr-TR')));
  }
  const worldCount = document.getElementById('pixelCount');
  if (worldCount && newPixels) worldCount.textContent = (Number(worldCount.textContent.replace(/\./g,'')) + newPixels).toLocaleString('tr-TR');
  draw();
  socket.emit('pixel:place', { x: point.x, y: point.y, color, brushSize, landOnly: landOnlyPaint, requestId });
}

function updateEnergyUI() {
  const current = (account?.owner || account?.infiniteEnergy) ? 500 : Math.max(0, Math.min(500, energy + Math.max(0, Date.now() - energyUpdatedAt) / 1000));
  const value = document.getElementById('energyValue');
  const fill = document.getElementById('energyFill');
  if (value) value.textContent = `${current.toFixed(1).replace('.0','')} / 500`;
  if (fill) fill.style.width = `${current / 5}%`;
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

function ensureRBControls() {
  let panel = document.getElementById('rbMapControls');
  const allowed = account && ['owner','admin'].includes(account.role);
  if (!allowed) { if (panel) panel.remove(); rbMode = false; rbSelection = null; return; }
  if (panel) return;
  panel = document.createElement('div');
  panel.id = 'rbMapControls';
  panel.hidden = true;
  panel.style.cssText = 'position:fixed;z-index:120;top:76px;left:50%;transform:translateX(-50%);display:none;gap:7px;align-items:center;flex-wrap:wrap;padding:9px 11px;border:1px solid #f4c6c2;border-radius:13px;background:rgba(255,250,249,1);box-shadow:0 5px 22px rgba(60,35,35,.18);font:700 11px system-ui;color:#713b38;max-width:calc(100vw - 20px)';
  const toggle = document.createElement('button'); toggle.id='rbToggle'; toggle.textContent='RB alanı seç';
  toggle.style.cssText='border:0;border-radius:9px;padding:9px 12px;background:#b94f49;color:white;font-weight:800';
  const apply = document.createElement('button'); apply.id='rbApply'; apply.textContent='RB uygula'; apply.hidden=true;
  apply.style.cssText='border:0;border-radius:9px;padding:9px 12px;background:#7d302c;color:white;font-weight:800';
  const cancel = document.createElement('button'); cancel.id='rbCancel'; cancel.textContent='İptal'; cancel.hidden=true;
  cancel.style.cssText='border:0;border-radius:9px;padding:9px 12px;background:#e9eeee;color:#42585a;font-weight:800';
  const close = document.createElement('button'); close.id='rbClose'; close.textContent='×'; close.title='RB panelini kapat'; close.setAttribute('aria-label','RB panelini kapat');
  close.style.cssText='border:0;border-radius:9px;width:34px;height:34px;background:#26383d;color:white;font-size:22px;font-weight:800;line-height:1';
  const hint = document.createElement('span'); hint.id='rbHint'; hint.textContent='Haritada alanı çizerek seç.';
  panel.append(toggle,apply,cancel,hint,close); document.body.append(panel);
  toggle.addEventListener('click',()=>{rbMode=!rbMode;rbSelection=null;toggle.textContent=rbMode?'RB seçiminden çık':'RB alanı seç';apply.hidden=true;cancel.hidden=!rbMode;hint.textContent=rbMode?'Haritada parmağınla sürükleyerek dikdörtgen çiz.':'Haritada alanı çizerek seç.';canvas.style.cursor=rbMode?'crosshair':'grab';draw();});
  const stopRB=()=>{rbMode=false;rbSelection=null;panel.hidden=true;panel.style.display='none';toggle.textContent='RB alanı seç';apply.hidden=true;cancel.hidden=true;hint.textContent='Haritada alanı çizerek seç.';canvas.style.cursor='grab';draw();};
  cancel.addEventListener('click',()=>{rbMode=false;rbSelection=null;toggle.textContent='RB alanı seç';apply.hidden=true;cancel.hidden=true;hint.textContent='Haritada alanı çizerek seç.';canvas.style.cursor='grab';draw();});
  close.addEventListener('click',stopRB);
  if(new URLSearchParams(location.search).get('rb')==='1'){
    history.replaceState({},'',location.pathname+location.hash);
    panel.hidden=false; panel.style.display='flex';
  }
  apply.addEventListener('click',async()=>{
    if(!rbSelection||rbSubmitting)return;
    const a=rbSelection; const minX=Math.min(a.x1,a.x2),maxX=Math.max(a.x1,a.x2),minY=Math.min(a.y1,a.y2),maxY=Math.max(a.y1,a.y2);
    const cells=(maxX-minX+1)*(maxY-minY+1);
    if(cells>250000){toast('RB alanı en fazla 250.000 hücre olabilir.');return;}
    if(!confirm(`Seçilen ${cells.toLocaleString('tr-TR')} hücrelik alanı beyaza sıfırlamak istiyor musun?`))return;
    rbSubmitting=true;apply.disabled=true;hint.textContent='RB uygulanıyor…';
    try{
      const response=await fetch('/api/admin/rb',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${savedToken}`},body:JSON.stringify({x1:minX,y1:minY,x2:maxX,y2:maxY})});
      const data=await response.json();if(!response.ok)throw new Error(data.error||'RB uygulanamadı.');
      toast(`RB tamamlandı. ${Number(data.removed||0).toLocaleString('tr-TR')} piksel sıfırlandı.`);
      stopRB();
    }catch(error){toast(error.message);hint.textContent='Tekrar deneyebilirsin.';}
    finally{rbSubmitting=false;apply.disabled=false;draw();}
  });
}
function setAccount(nextAccount) {
  account = nextAccount || null;
  ensureRBControls();
  isLoggedIn = Boolean(account);
  username = account?.username || '';
  document.getElementById('playerNameLabel').textContent = account?.nickname || username || 'Giriş yap';
  document.getElementById('profileButton').classList.toggle('owner',Boolean(account?.owner));
  energy = Number(account?.energy ?? 500); energyUpdatedAt = Number(account?.energyUpdatedAt || Date.now()); updateEnergyUI();
  setAvatar('topAvatar', 'topAvatarLetter', account?.avatar, username);
  document.getElementById('profileTitle').textContent = account?.nickname || username || 'PixelBaykal';
  const profileCard=document.querySelector('.profile-card');
  profileCard.className='modal-card profile-card font-'+(account?.font||'default');
  const avatarFrame=document.querySelector('.profile-avatar-wrap'); avatarFrame.className='profile-avatar-wrap'+(['owner','admin','moderator'].includes(account?.role)&&account?.frame&&account.frame!=='none'?' frame-'+account.frame:'');
  const bannerStyle=document.getElementById('profileBannerPreview'); bannerStyle.className='profile-banner bg-'+(['owner','admin','moderator'].includes(account?.role)?(account?.profileBackground||'mint'):'mint');
  profileCard.classList.toggle('owner-custom-bg', Boolean(['owner','admin','moderator'].includes(account?.role) && account?.profileBackgroundImage));
  profileCard.style.backgroundImage = ['owner','admin','moderator'].includes(account?.role) && account?.profileBackgroundImage
    ? `linear-gradient(rgba(250,254,251,.08),rgba(250,254,251,.12)),url(\"${account.profileBackgroundImage}\")` : '';
  document.getElementById('ownerBadge').hidden=!(account && ['owner','admin','moderator'].includes(account.role));
  document.getElementById('ownerBadge').textContent=account?.owner?'✦ OWNER':account?.role==='admin'?'✦ ADMIN':account?.role==='moderator'?'✦ MOD':'✦';
  document.getElementById('ownerGallery').hidden=!(account && ['owner','admin','moderator'].includes(account.role));
  document.getElementById('staffProfileTab').hidden=!(account?.owner||account?.role==='admin');
  document.getElementById('staffProfileTab').textContent='Admin Panel';
  const adminHome=document.getElementById('adminHomeButton');if(adminHome)adminHome.hidden=!(account?.owner||account?.role==='admin');
  if(document.getElementById('fontInput')) document.getElementById('fontInput').value=account?.font||'default';
  if(document.getElementById('frameInput')) document.getElementById('frameInput').value=account?.frame||'none';
  if(document.getElementById('profileBackgroundInput')) document.getElementById('profileBackgroundInput').value=account?.profileBackground||'mint';
  updateBrushOptions();
  document.getElementById('profileSubtitle').textContent = account?.bio || (account ? `@${username}` : 'Dünyada kendi izini bırak.');
  const bannerNode = document.getElementById('profileBannerPreview');
  if (bannerNode) { bannerNode.style.backgroundImage = account?.banner ? `url(\"${account.banner}\")` : ''; }
  if (document.getElementById('nicknameInput')) document.getElementById('nicknameInput').value = account?.nickname || username;
  if (document.getElementById('bioInput')) document.getElementById('bioInput').value = account?.bio || '';
  document.getElementById('profileUsername').textContent = account ? `@${username}` : '';
  document.getElementById('profileBannerPreview').style.backgroundImage = account?.banner ? `url(\"${account.banner}\")` : ''; 
  setAvatar('profileAvatarPreview', 'profileAvatarLetter', account?.avatar, account?.nickname || username || 'P');
  document.getElementById('profileAvatarLetter').textContent = (account?.nickname || username || 'P').charAt(0).toUpperCase();
  const bannerEdit = document.querySelector('.banner-edit');
  if (bannerEdit) bannerEdit.hidden = !account;

  const statsNode = document.getElementById('profileStats');
  statsNode.replaceChildren();
  if (account) {
    const pieces = [
      [Number(account.pixelsPlaced || 0).toLocaleString('tr-TR'), 'PİKSEL'],
      [String(account.level || (Math.floor(Number(account.pixelsPlaced || 0) / 100) + 1)), 'SEVİYE'],
      [account.owner ? 'OWNER' : (account.role === 'admin' ? 'ADMIN' : 'OYUNCU'), 'ROL']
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
    if (account.role === 'admin' || account.owner) actions.append(makeActionButton('Moderasyon paneli', '', () => { location.href = '/admin.html'; }));
    actions.append(makeActionButton('Çıkış yap', 'danger', logout));
  } else {
    actions.append(makeActionButton('Giriş yap / Hesap oluştur', '', () => { closeModal('profileModal'); openAuth(); }));
  }
}

async function openPublicProfile(playerName) {
  const requested = String(playerName || '').trim();
  if (!requested) return;
  const modal = document.getElementById('publicProfileModal');
  document.getElementById('publicProfileName').textContent = 'Yükleniyor…';
  document.getElementById('publicProfileUsername').textContent = '';
  document.getElementById('publicProfileBio').textContent = '';
  document.getElementById('publicProfileStats').replaceChildren();
  document.getElementById('publicProfileRole').hidden = true;
  modal.classList.remove('hidden');
  try {
    const response = await fetch('/api/profile/' + encodeURIComponent(requested));
    const data = await response.json();
    if (!response.ok || !data.profile) throw new Error(data.error || 'Profil bulunamadı.');
    const profile = data.profile;
    document.getElementById('publicProfileName').textContent = profile.nickname || profile.username;
    document.getElementById('publicProfileUsername').textContent = '@' + profile.username;
    document.getElementById('publicProfileBio').textContent = profile.bio || 'Bu oyuncu henüz bir açıklama eklemedi.';
    const banner = document.getElementById('publicProfileBanner');
    banner.style.backgroundImage = profile.banner ? `url("${profile.banner}")` : '';
    const avatar = document.getElementById('publicProfileAvatar');
    avatar.replaceChildren();
    if (profile.avatar) { const img = document.createElement('img'); img.src = profile.avatar; img.alt = ''; avatar.append(img); }
    else avatar.textContent = (profile.nickname || profile.username || '?').charAt(0).toUpperCase();
    const role = document.getElementById('publicProfileRole');
    const roleLabels = { owner: '✦ OWNER', admin: '✦ ADMIN', moderator: '✦ MOD' };
    if (roleLabels[profile.role]) { role.textContent = roleLabels[profile.role]; role.hidden = false; }
    const stats = document.getElementById('publicProfileStats');
    for (const [value, label] of [[Number(profile.pixelsPlaced || 0).toLocaleString('tr-TR'), 'PİKSEL'], [new Date(profile.createdAt || Date.now()).toLocaleDateString('tr-TR'), 'KATILDI']]) {
      const item = document.createElement('div'); const strong = document.createElement('strong'); strong.textContent = value; const small = document.createElement('small'); small.textContent = label; item.append(strong, small); stats.append(item);
    }
    document.getElementById('publicProfileJoined').textContent = 'PixelBaykal oyuncu profili';
  } catch (error) { closeModal('publicProfileModal'); toast(error.message || 'Profil açılamadı.'); }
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
    if(!activeTemplate && localStorage.getItem('pixel-active-template')){try{const fd=await featureApi('/api/features');featureData=fd;const saved=(fd.templates||[]).find(t=>t.id===localStorage.getItem('pixel-active-template'));if(saved){activeTemplate=saved;templateImage=new Image();templateImage.onload=()=>{cacheTemplatePixels();draw();};templateImage.src=saved.image;}}catch{}}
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
    if(!activeTemplate && localStorage.getItem('pixel-active-template')){try{const fd=await featureApi('/api/features');featureData=fd;const saved=(fd.templates||[]).find(t=>t.id===localStorage.getItem('pixel-active-template'));if(saved){activeTemplate=saved;templateImage=new Image();templateImage.onload=()=>{cacheTemplatePixels();draw();};templateImage.src=saved.image;}}catch{}}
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


async function featureApi(url,method='GET',body=null){
 const opts={method,headers:{Authorization:`Bearer ${savedToken}`}};
 if(body){opts.headers['Content-Type']='application/json';opts.body=JSON.stringify(body);}
 return apiJson(url,opts);
}
async function loadFeatures(force=true){
 if(!force && featureDataLoadedAt && Date.now()-featureDataLoadedAt<12000){renderFeatures();return;}
 try{featureData=await featureApi('/api/features');featureDataLoadedAt=Date.now();renderFeatures();}catch(e){toast(e.message);}
}
function featureImage(file,max=512,paletteMatch=false){
 return new Promise((resolve,reject)=>{const img=new Image(),u=URL.createObjectURL(file);img.onload=()=>{try{const scale=Math.min(1,max/Math.max(img.width,img.height));const c=document.createElement('canvas');c.width=Math.max(1,Math.round(img.width*scale));c.height=Math.max(1,Math.round(img.height*scale));const cx=c.getContext('2d',{willReadFrequently:true});cx.imageSmoothingEnabled=true;cx.imageSmoothingQuality='high';cx.drawImage(img,0,0,c.width,c.height);if(paletteMatch){const frame=cx.getImageData(0,0,c.width,c.height),data=frame.data,palette=COLORS.map(hex=>[parseInt(hex.slice(1,3),16),parseInt(hex.slice(3,5),16),parseInt(hex.slice(5,7),16)]);for(let i=0;i<data.length;i+=4){if(data[i+3]<20)continue;let best=0,dist=Infinity;for(let j=0;j<palette.length;j++){const dr=data[i]-palette[j][0],dg=data[i+1]-palette[j][1],db=data[i+2]-palette[j][2],d=dr*dr+dg*dg+db*db;if(d<dist){dist=d;best=j;}}data[i]=palette[best][0];data[i+1]=palette[best][1];data[i+2]=palette[best][2];}cx.putImageData(frame,0,0);}URL.revokeObjectURL(u);resolve({data:c.toDataURL(paletteMatch?'image/png':'image/webp',paletteMatch?undefined:0.9),width:c.width,height:c.height});}catch(err){URL.revokeObjectURL(u);reject(err);}};img.onerror=()=>{URL.revokeObjectURL(u);reject(new Error('Görsel okunamadı.'));};img.src=u;});
}
function cacheTemplatePixels(){if(!templateImage?.complete||!templateImage.naturalWidth)return;const c=document.createElement('canvas');c.width=templateImage.naturalWidth;c.height=templateImage.naturalHeight;const tc=c.getContext('2d',{willReadFrequently:true});tc.drawImage(templateImage,0,0);templatePixelData=tc.getImageData(0,0,c.width,c.height).data;}
function renderFeatures(){
 const root=document.getElementById('featureContent'); if(!root)return;
 root.innerHTML='<div id="featureView"></div>';
 showFeatureTab(activeProfileTab);
}
function showFeatureTab(tab){
 const v=document.getElementById('featureView');if(!v)return;
 if(tab==='statistics'){
  v.innerHTML='<h3>Günlük sıralama</h3><p>Bugün en çok piksel yerleştiren oyuncular.</p><div id="detailedStats" class="detailed-stats"><div class="stats-loading">Sıralama yükleniyor…</div></div>';
  featureApi('/api/leaderboard/daily').then(data=>{const root=document.getElementById('detailedStats');if(!root)return;const rows=data.leaderboard||[];root.innerHTML=rows.length?rows.map((u,i)=>`<div class="detailed-stat"><small>#${i+1} · ${escapeFeature(u.name)}</small><strong>${Number(u.count||0).toLocaleString('tr-TR')} px</strong></div>`).join(''):'Bugün henüz sıralama verisi yok.';}).catch(e=>{const root=document.getElementById('detailedStats');if(root)root.textContent=e.message;});
 }else if(tab==='templates'){
  v.innerHTML=`<h3>Şablon Atölyesi</h3><p>Görselini yükle, önizlemesini kontrol et ve haritaya yerleştir. Şablon renkleri doğrudan kalemle örneklenir.</p>
  <div class="template-workbench"><div class="template-upload-card"><label>Şablon adı<input id="tplName" placeholder="Örn. Türkiye bayrağı" maxlength="32"></label>
  <label class="template-file-button">Görsel seç<input id="tplFile" type="file" accept="image/png,image/jpeg,image/webp"></label>
  <label>En büyük boyut<select id="tplMaxSize"><option value="128">128 px · Küçük</option><option value="256" selected>256 px · Dengeli</option><option value="384">384 px · Detaylı</option><option value="512">512 px · Çok detaylı</option></select></label>
  <label class="template-check"><input id="tplPaletteMatch" type="checkbox" ${templatePaletteMatch?'checked':''}> Renkleri PixelBaykal paletine uyarla</label>
  <label class="template-check"><input id="tplOverlayVisible" type="checkbox" ${templateOverlayVisible?'checked':''}> Haritada şablon önizlemesini göster</label>
  <button id="tplUploadButton" class="template-primary" disabled>Haritaya yerleştir</button></div>
  <div class="template-preview-card"><div class="template-preview-stage"><img id="tplLivePreview" alt="Şablon önizlemesi"><span id="tplPreviewEmpty">Görsel seçince önizleme burada görünecek</span></div><div class="template-preview-meta"><b id="tplPreviewName">Henüz görsel seçilmedi</b><small id="tplPreviewSize">En-boy oranı korunur</small></div></div></div><div id="tplList"></div>`;
  const fileInput=document.getElementById('tplFile'), preview=document.getElementById('tplLivePreview'), uploadButton=document.getElementById('tplUploadButton');
  let pendingTemplateImage=null, pendingTemplateFile=null;
  document.getElementById('tplOverlayVisible').onchange=e=>{templateOverlayVisible=e.target.checked;localStorage.setItem('pixel-template-overlay',templateOverlayVisible?'on':'off');draw();};
  document.getElementById('tplPaletteMatch').onchange=e=>{templatePaletteMatch=e.target.checked;localStorage.setItem('pixel-template-palette',templatePaletteMatch?'on':'off');if(pendingTemplateFile)prepareTemplatePreview(pendingTemplateFile);};
  async function prepareTemplatePreview(file){try{pendingTemplateFile=file;uploadButton.disabled=true;document.getElementById('tplPreviewName').textContent='Görsel hazırlanıyor…';const max=Number(document.getElementById('tplMaxSize').value||256);pendingTemplateImage=await featureImage(file,max,templatePaletteMatch);preview.src=pendingTemplateImage.data;preview.hidden=false;document.getElementById('tplPreviewEmpty').hidden=true;document.getElementById('tplPreviewName').textContent=document.getElementById('tplName').value.trim()||file.name.replace(/\.[^.]+$/,'');document.getElementById('tplPreviewSize').textContent=`${pendingTemplateImage.width} × ${pendingTemplateImage.height} px · Oran korundu`;uploadButton.disabled=false;}catch(err){toast(err.message||'Önizleme hazırlanamadı.');}}
  fileInput.onchange=e=>{const f=e.target.files?.[0];if(f)prepareTemplatePreview(f);};
  document.getElementById('tplMaxSize').onchange=()=>{if(pendingTemplateFile)prepareTemplatePreview(pendingTemplateFile);};
  document.getElementById('tplName').oninput=()=>{const n=document.getElementById('tplName').value.trim();document.getElementById('tplPreviewName').textContent=n||pendingTemplateFile?.name||'Şablon önizlemesi';};
  uploadButton.onclick=async()=>{try{if(!pendingTemplateImage)throw Error('Önce bir görsel seç.');const name=document.getElementById('tplName').value.trim()||pendingTemplateFile.name.replace(/\.[^.]+$/,'').slice(0,32)||'Şablon';const im=pendingTemplateImage;const tx=Math.round(WORLD_SIZE*(35+180)/360-im.width/2);const ty=Math.round(mapY(39)-im.height/2);uploadButton.disabled=true;const result=await featureApi('/api/templates','POST',{name,image:im.data,x:tx,y:ty,width:im.width,height:im.height});const item=result.template||result;await loadFeatures(true);activateTemplate(item,true,true);toast('Şablon haritaya yerleştirildi. Tek parmakla taşı, iki parmakla boyutlandır.');}catch(err){toast(err.message||'Şablon yüklenemedi.');uploadButton.disabled=false;}};
  const list=document.getElementById('tplList');(featureData.templates||[]).forEach(t=>{const row=document.createElement('div');row.className='feature-row template-saved-row';row.innerHTML=`<img src="${t.image}" alt=""><span><b>${escapeFeature(t.name)}</b><small>${t.width} × ${t.height} px</small></span>`;const use=document.createElement('button');use.textContent='Seç';use.onclick=()=>activateTemplate(t,false);const move=document.createElement('button');move.textContent='Düzenle';move.onclick=()=>activateTemplate(t,true);const del=document.createElement('button');del.textContent='Sil';del.onclick=async()=>{if(!confirm('Bu şablon silinsin mi?'))return;await featureApi('/api/templates/'+t.id,'DELETE');if(activeTemplate?.id===t.id){activeTemplate=null;templateImage=null;templatePixelData=null;localStorage.removeItem('pixel-active-template');draw();}await loadFeatures(true);showFeatureTab('templates');};row.append(use,move,del);list.append(row);});
 }else if(tab==='clans'){
  v.innerHTML=`<h3>Klanlar</h3><p>Klanını yönet veya diğer klanları keşfet.</p>${featureData.clan?`<div class="clan-current">${featureData.clan.image?`<img src="${featureData.clan.image}" alt="Klan fotoğrafı" style="width:76px;height:76px;object-fit:cover;border-radius:14px">`:''}<h3>${escapeFeature(featureData.clan.name)}</h3><p>${escapeFeature(featureData.clan.description||'')}</p><p>${featureData.clan.members.length} üye · ${Number(featureData.clan.totalPixels||0).toLocaleString('tr-TR')} toplam px</p><button id="editClanProfile">Klan profilini düzenle</button><div id="clanEditForm" hidden><label>Klan adı<input id="editClanName" maxlength="24" value="${escapeFeature(featureData.clan.name)}"></label><label>Açıklama<input id="editClanDesc" maxlength="160" value="${escapeFeature(featureData.clan.description||'')}"></label><label>Klan profil fotoğrafı<input id="editClanImage" type="file" accept="image/png,image/jpeg,image/webp"></label><button id="saveClanProfile">Kaydet</button></div><button id="leaveClan">Klandan ayrıl</button></div>`:''}<button id="showClanCreate" type="button">＋ Yeni klan oluştur</button><div id="clanCreateForm" hidden><label>Klan adı<input id="clanName" maxlength="24"></label><label>Açıklama<input id="clanDesc" maxlength="160"></label><label>Klan görseli<input id="clanImage" type="file" accept="image/png,image/jpeg,image/webp"></label><button id="createClan">Klan kur</button></div><h4>Diğer klanlar</h4><div id="clanList"></div>`;
  if(featureData.clan){document.getElementById('editClanProfile').onclick=()=>{document.getElementById('clanEditForm').hidden=!document.getElementById('clanEditForm').hidden;};document.getElementById('saveClanProfile').onclick=async()=>{try{const file=document.getElementById('editClanImage').files[0];const image=file?(await featureImage(file,512)).data:featureData.clan.image;await featureApi('/api/clans/'+featureData.clan.id,'PUT',{name:document.getElementById('editClanName').value,description:document.getElementById('editClanDesc').value,image});toast('Klan profili güncellendi.');await loadFeatures();showFeatureTab('clans');}catch(e){toast(e.message);}};}
  if(featureData.clan)document.getElementById('leaveClan').onclick=async()=>{try{await featureApi('/api/clans/leave','POST',{});await loadFeatures();showFeatureTab('clans');}catch(e){toast(e.message);}};
  document.getElementById('showClanCreate').onclick=()=>{document.getElementById('clanCreateForm').hidden=!document.getElementById('clanCreateForm').hidden;};
  document.getElementById('createClan').onclick=async()=>{try{const file=document.getElementById('clanImage').files[0];const image=file?(await featureImage(file,512)).data:null;await featureApi('/api/clans','POST',{name:document.getElementById('clanName').value,description:document.getElementById('clanDesc').value,image});toast('Klan kuruldu.');await loadFeatures();showFeatureTab('clans');}catch(e){toast(e.message);}};
  const list=document.getElementById('clanList');(featureData.clans||[]).forEach(c=>{const r=document.createElement('div');r.className='feature-row';r.innerHTML=`${c.image?`<img src="${c.image}" alt="Klan görseli">`:''}<span><b>${escapeFeature(c.name)}</b><small>${c.members} üye · ${Number(c.totalPixels||0).toLocaleString('tr-TR')} toplam px · ${escapeFeature(c.description||'')}</small></span>`;const b=document.createElement('button');b.textContent='Katıl';b.onclick=async()=>{try{await featureApi('/api/clans/'+c.id+'/join','POST',{});toast('Klana katıldın.');await loadFeatures();}catch(e){toast(e.message);}};if(!featureData.clan)r.append(b);if(['owner','admin'].includes(account?.role)){const del=document.createElement('button');del.textContent='Klanı sil';del.className='danger';del.onclick=async()=>{if(!confirm(`${c.name} klanını silmek istiyor musun?`))return;try{await featureApi('/api/admin/clans/'+c.id,'DELETE');toast('Klan silindi.');await loadFeatures();showFeatureTab('clans');}catch(e){toast(e.message);}};r.append(del);}list.append(r);});
 }else if(tab==='posts'){
  v.innerHTML=`<h3>Topluluk gönderileri</h3><label>Başlık<input id="postTitle" maxlength="40"></label><label>Açıklama<textarea id="postDesc" maxlength="240"></textarea></label><div class="template-post-picker"><label>Paylaşılacak şablon<select id="postTemplate">${(featureData.templates||[]).map(t=>`<option value="${t.id}">${escapeFeature(t.name)}</option>`).join('')}</select></label><div class="template-post-preview"><img id="postTemplatePreview" alt="Şablon önizlemesi"><span id="postTemplatePreviewName"></span></div></div><button id="postPublish">Yayınla</button><div id="postList"></div>`;
  const previewPostTemplate=()=>{const t=(featureData.templates||[]).find(x=>x.id===document.getElementById('postTemplate').value);const im=document.getElementById('postTemplatePreview');im.src=t?.image||'';document.getElementById('postTemplatePreviewName').textContent=t?.name||'Şablon seç';};document.getElementById('postTemplate').onchange=previewPostTemplate;previewPostTemplate();document.getElementById('postPublish').onclick=async()=>{try{const t=(featureData.templates||[]).find(x=>x.id===document.getElementById('postTemplate').value);if(!t)throw Error('Önce Şablonlarım bölümünden bir şablon ekle.');await featureApi('/api/posts','POST',{title:document.getElementById('postTitle').value,description:document.getElementById('postDesc').value,templateId:t.id});toast('Gönderi yayınlandı.');await loadFeatures();showFeatureTab('posts');}catch(e){toast(e.message);}};
  const list=document.getElementById('postList');(featureData.posts||[]).forEach(p=>{const r=document.createElement('div');r.className='feature-row';r.innerHTML=`<img src="${p.image}"><span><b>${escapeFeature(p.title)}</b><small>${escapeFeature(p.author)} · ${escapeFeature(p.description||'')}</small></span>`;const b=document.createElement('button');b.textContent='Şablonlarıma ekle';b.onclick=async()=>{try{await featureApi('/api/posts/'+p.id+'/add-template','POST',{x:Math.floor(camera.x),y:Math.floor(camera.y)});toast('Şablonlarına eklendi.');await loadFeatures();}catch(e){toast(e.message);}};r.append(b);if(['owner','admin'].includes(account?.role)){const del=document.createElement('button');del.textContent='Gönderiyi sil';del.className='danger';del.onclick=async()=>{if(!confirm('Bu gönderi silinsin mi?'))return;try{await featureApi('/api/admin/posts/'+p.id,'DELETE');await loadFeatures();showFeatureTab('posts');}catch(e){toast(e.message);}};r.append(del);}list.append(r);});
 }else if(tab==='settings'){
  v.innerHTML=`<h3>Görünüm</h3><label>Arayüz teması<select id="themeChoice"><option value="mint">Mint</option><option value="dark">Koyu</option><option value="ocean">Okyanus</option><option value="sunset">Gün batımı</option></select></label><label class="template-overlay-setting"><input id="templateOverlayChoice" type="checkbox" ${templateOverlayVisible?'checked':''}> Şablonları normal modda göster</label><label class="template-overlay-setting"><input id="pixelGridOutlineChoice" type="checkbox" ${localStorage.getItem('pixel-grid-outline')==='on'?'checked':''}> Piksellerin kenar çizgilerini göster</label><p>Tema ve görünüm tercihleri bu cihazda saklanır.</p>`;
  const sel=document.getElementById('themeChoice');sel.value=localStorage.getItem('pixel-theme')==='newyear'?'mint':(localStorage.getItem('pixel-theme')||'mint');sel.onchange=()=>{document.body.dataset.theme=sel.value;localStorage.setItem('pixel-theme',sel.value);localStorage.setItem('pixel-theme-version','1');draw();};document.getElementById('templateOverlayChoice').onchange=e=>{templateOverlayVisible=e.target.checked;localStorage.setItem('pixel-template-overlay',templateOverlayVisible?'on':'off');draw();};document.getElementById('pixelGridOutlineChoice').onchange=e=>{showPixelOutlines=e.target.checked;localStorage.setItem('pixel-grid-outline',showPixelOutlines?'on':'off');draw();};
 }else if(tab==='staff'){
  const isOwner=Boolean(account?.owner||account?.role==='owner');
  v.innerHTML=`<h3>Admin Panel</h3><p>Yetkiler, moderasyon ve oyuncu yönetimi tek panelde.</p>${isOwner?`<h4>Rol yönetimi</h4><label>Kullanıcı adı<input id="staffName"></label><label>Rol<select id="staffRole"><option value="player">Oyuncu</option><option value="moderator">Moderatör</option><option value="admin">Admin</option></select></label><button id="staffSave">Yetkiyi kaydet</button>`:''}<hr><h4>Oyuncu işlemleri</h4><label>Kullanıcı adı<input id="banName" placeholder="Oyuncu adı"></label><label>İşlem süresi (dakika)<input id="banMinutes" type="number" min="1" max="43200" value="60"></label><div class="admin-action-grid"><button id="tempBanNow">Süreli ban</button>${isOwner?`<button id="permBanNow">Kalıcı ban</button>`:''}<button id="unbanNow">Banı kaldır</button><button id="muteNow">Sustur</button><button id="unmuteNow">Susturmayı kaldır</button></div><h4>Sonsuz enerji</h4><p>Seçilen oyuncuya sınırsız enerji ver veya geri al.</p><div class="admin-action-grid"><button id="energyOn">Sonsuz enerji ver</button><button id="energyOff">Sonsuz enerjiyi kaldır</button></div>${isOwner?`<h4>Owner işlemleri</h4><button id="resetCount" class="danger">Oyuncunun piksel sayısını sıfırla</button>`:''}<h4>RB</h4><p>Haritada alanı parmağınla çizerek sıfırla.</p><button id="openRBPanel">Haritada RB alanı seç</button>`;
  const getName=()=>document.getElementById('banName')?.value.trim()||'';
  const getMinutes=()=>Math.max(1,Math.min(43200,Number(document.getElementById('banMinutes')?.value||60)));
  const doModerate=async(action,minutes=getMinutes())=>{if(!getName())throw Error('Kullanıcı adı gir.');await featureApi('/api/admin/moderate','POST',{username:getName(),action,minutes});toast('İşlem uygulandı.');};
  if(isOwner)document.getElementById('staffSave').onclick=async()=>{try{await featureApi('/api/owner/role','POST',{username:document.getElementById('staffName').value,role:document.getElementById('staffRole').value});toast('Yetki güncellendi.');}catch(e){toast(e.message);}};
  document.getElementById('tempBanNow').onclick=async()=>{try{await doModerate('ban');}catch(e){toast(e.message);}};
  if(document.getElementById('permBanNow'))document.getElementById('permBanNow').onclick=async()=>{try{if(!getName())throw Error('Kullanıcı adı gir.');await featureApi('/api/owner/ban','POST',{username:getName()});toast('Kalıcı ban uygulandı.');}catch(e){toast(e.message);}};
  document.getElementById('unbanNow').onclick=async()=>{try{await doModerate('unban',1);}catch(e){toast(e.message);}};
  document.getElementById('muteNow').onclick=async()=>{try{await doModerate('mute');}catch(e){toast(e.message);}};
  document.getElementById('unmuteNow').onclick=async()=>{try{await doModerate('unmute',1);}catch(e){toast(e.message);}};
  for(const [id,enabled] of [['energyOn',true],['energyOff',false]])document.getElementById(id).onclick=async()=>{try{if(!getName())throw Error('Kullanıcı adı gir.');await featureApi('/api/admin/infinite-energy','POST',{username:getName(),enabled});toast(enabled?'Sonsuz enerji verildi.':'Sonsuz enerji kaldırıldı.');}catch(e){toast(e.message);}};
  if(isOwner)document.getElementById('resetCount').onclick=async()=>{try{if(!getName())throw Error('Kullanıcı adı gir.');await featureApi('/api/owner/reset-pixels','POST',{username:getName()});toast('Piksel sayısı sıfırlandı.');}catch(e){toast(e.message);}};
  document.getElementById('openRBPanel').onclick=()=>{location.href='/?rb=1';};
 }
}
function escapeFeature(s){return String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function activateTemplate(t,adjust=false,focusTurkey=false){
 activeTemplate={...t};localStorage.setItem('pixel-active-template',t.id);templateMode=false;templateMoveMode=Boolean(adjust);templateImage=new Image();templatePixelData=null;templateImage.onload=()=>{cacheTemplatePixels();draw();};templateImage.src=t.image;
 if(focusTurkey){camera.x=(35+180)/360*WORLD_SIZE;camera.y=mapY(39);camera.zoom=Math.max(camera.zoom,0.35);}
 closeModal('profileModal');document.getElementById('templateEditorBar').hidden=!templateMoveMode;draw();requestViewport();
 if(adjust)toast('Tek parmakla taşı, iki parmakla boyutlandır.');else toast('Şablon seçildi. Kalem menüsünden Şablon modunu açabilirsin.');
}

document.getElementById('profileButton').addEventListener('click', () => document.getElementById('profileModal').classList.remove('hidden'));
document.getElementById('adminHomeButton')?.addEventListener('click',()=>{document.getElementById('profileModal').classList.remove('hidden');document.querySelector('[data-profile-tab="staff"]')?.click();});
function scaleActiveTemplate(factor){if(!activeTemplate)return;const cx=activeTemplate.x+activeTemplate.width/2,cy=activeTemplate.y+activeTemplate.height/2;const w=Math.max(8,Math.min(4096,Math.round(activeTemplate.width*factor))),h=Math.max(8,Math.min(4096,Math.round(activeTemplate.height*factor)));activeTemplate.width=w;activeTemplate.height=h;activeTemplate.x=Math.max(0,Math.round(cx-w/2));activeTemplate.y=Math.max(0,Math.round(cy-h/2));draw();}
document.getElementById('templateSizeDown')?.addEventListener('click',()=>scaleActiveTemplate(0.9));
document.getElementById('templateSizeUp')?.addEventListener('click',()=>scaleActiveTemplate(1.1));
document.getElementById('templateEditorDone').addEventListener('click',async()=>{if(!activeTemplate)return;try{await featureApi('/api/templates/'+activeTemplate.id,'PUT',{x:activeTemplate.x,y:activeTemplate.y,width:activeTemplate.width,height:activeTemplate.height});templateMoveMode=false;templateDrag=null;templateAdjustPinch=null;document.getElementById('templateEditorBar').hidden=true;templateOverlayVisible=true;localStorage.setItem('pixel-template-overlay','on');draw();toast('Şablon konumu ve boyutu kaydedildi.');}catch(e){toast(e.message);}});
document.querySelectorAll('[data-profile-tab]').forEach(btn=>btn.addEventListener('click',async()=>{
 const tab=btn.dataset.profileTab;
 if(tab!=='profile'&&!isLoggedIn){openAuth();return;}
 document.querySelectorAll('[data-profile-tab]').forEach(x=>x.classList.toggle('active',x===btn));
 const main=document.getElementById('profileMainContent'),extra=document.getElementById('profileFeatureContent');
 if(tab==='profile'){main.hidden=false;extra.hidden=true;document.querySelector('.profile-card').scrollTo({top:0,behavior:'smooth'});return;}
 main.hidden=true;extra.hidden=false;activeProfileTab=tab;extra.scrollTop=0;
 if(tab==='statistics'){showFeatureTab('statistics');return;}
 if(featureDataLoadedAt && Date.now()-featureDataLoadedAt<12000){showFeatureTab(tab);}else loadFeatures(true).then(()=>showFeatureTab(tab));
}));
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
    const data=await apiJson('/api/profile',{method:'PUT',headers:{'Content-Type':'application/json',Authorization:`Bearer ${savedToken}`},body:JSON.stringify({nickname:account?.nickname||username,bio:account?.bio||'',banner,font:account?.font||'default',frame:account?.frame||'none',profileBackground:account?.profileBackground||'mint'})});
    setAccount(data.account); toast('Profil bannerı güncellendi!');
  } catch(error){ toast(error.message); } finally { event.target.value=''; }
});
document.getElementById('ownerBackgroundInput').addEventListener('change', async event => {
  const file = event.target.files?.[0]; if (!file) return;
  if (!account || !['owner','admin','moderator'].includes(account.role)) { toast('Bu özellik yetkili hesaplara açık.'); event.target.value=''; return; }
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) { toast('PNG, JPG veya WEBP seç.'); event.target.value=''; return; }
  try {
    const image = new Image(); const url = URL.createObjectURL(file);
    await new Promise((resolve,reject)=>{ image.onload=resolve; image.onerror=reject; image.src=url; });
    const scale = Math.min(1, 1200 / image.naturalWidth, 900 / image.naturalHeight);
    const preview = document.createElement('canvas'); preview.width=Math.max(1,Math.round(image.naturalWidth*scale)); preview.height=Math.max(1,Math.round(image.naturalHeight*scale));
    preview.getContext('2d').drawImage(image,0,0,preview.width,preview.height); URL.revokeObjectURL(url);
    const profileBackgroundImage = preview.toDataURL('image/webp',0.58);
    const data = await apiJson('/api/profile',{method:'PUT',headers:{'Content-Type':'application/json',Authorization:`Bearer ${savedToken}`},body:JSON.stringify({nickname:account.nickname||username,bio:account.bio||'',banner:account.banner||'',font:account.font||'default',frame:account.frame||'none',profileBackground:account.profileBackground||'mint',profileBackgroundImage})});
    setAccount(data.account); toast('Galerinden profil arka planı eklendi!');
  } catch(error) { toast(error.message || 'Arka plan yüklenemedi.'); }
  finally { event.target.value=''; }
});

document.getElementById('profileEditor').addEventListener('submit', async event => {
  event.preventDefault(); if (!isLoggedIn) return;
  const nickname=document.getElementById('nicknameInput').value.trim();
  const bio=document.getElementById('bioInput').value.trim();
  try {
    const data=await apiJson('/api/profile',{method:'PUT',headers:{'Content-Type':'application/json',Authorization:`Bearer ${savedToken}`},body:JSON.stringify({nickname,bio,banner:account?.banner||'',font:document.getElementById('fontInput').value,frame:document.getElementById('frameInput').value,profileBackground:document.getElementById('profileBackgroundInput').value})});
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

}
document.getElementById('paletteToggle').addEventListener('click', () => togglePanel('palettePanel'));
document.getElementById('chatToggle').addEventListener('click', () => togglePanel('chatPanel'));

document.getElementById('pencilToggle').addEventListener('click', () => { pencilMode=!pencilMode; document.getElementById('pencilToggle').classList.toggle('active',pencilMode); document.getElementById('mapHint').textContent=pencilMode?'Kalem açık · Tek parmakla çiz, iki parmakla yakınlaştır':'Renk seç · Karaya dokun'; toast(pencilMode?'Kalem modu açıldı':'Kalem modu kapatıldı'); });
function showPaintModeMenu(){document.getElementById('paintModeMenu').hidden=false;}
document.getElementById('pencilToggle').addEventListener('contextmenu',e=>{e.preventDefault();showPaintModeMenu();});
document.getElementById('pencilToggle').addEventListener('touchstart',()=>{window.__pencilHold=setTimeout(showPaintModeMenu,550);},{passive:true});
['touchend','touchcancel'].forEach(ev=>document.getElementById('pencilToggle').addEventListener(ev,()=>clearTimeout(window.__pencilHold)));
document.querySelectorAll('[data-paint-mode]').forEach(btn=>btn.addEventListener('click',()=>{if(btn.dataset.paintMode==='template'&&!activeTemplate){toast('Önce profil menüsünden bir şablon seç.');return;}templateMode=btn.dataset.paintMode==='template';document.getElementById('paintModeMenu').hidden=true;toast(templateMode?'Şablon modu seçildi':'Normal kalem seçildi');draw();}));
function updateBrushOptions(){const count=Number(account?.pixelsPlaced||0);document.querySelectorAll('[data-brush]').forEach(btn=>{const size=Number(btn.dataset.brush);const unlocked=Boolean(account?.owner||account?.role==='admin')||size===1||(size===3&&count>=10000)||(size===5&&count>=50000);btn.disabled=false;btn.classList.toggle('locked',!unlocked);btn.classList.toggle('selected',size===brushSize);btn.title=unlocked?`${size}×${size}`:`${size===3?'10.000':'50.000'} piksel yerleştirmen gerekiyor`;});if(!account?.owner&&account?.role!=='admin'&&(![1,3,5].includes(brushSize)||(brushSize===3&&count<10000)||(brushSize===5&&count<50000)))brushSize=1;}
const brushPicker=document.getElementById('brushPicker');
const landOnlyToggle=document.getElementById('landOnlyToggle');
if(landOnlyToggle){landOnlyToggle.checked=landOnlyPaint;landOnlyToggle.addEventListener('change',()=>{landOnlyPaint=landOnlyToggle.checked;localStorage.setItem('pixel-land-only',landOnlyPaint?'on':'off');toast(landOnlyPaint?'Yalnızca kara boyama açık':'Normal boyama açık');});}
const brushToggle=document.getElementById('brushToggle');
brushToggle?.addEventListener('click',()=>{const open=brushPicker.hidden;brushPicker.hidden=!open;brushToggle.setAttribute('aria-expanded',String(open));brushToggle.setAttribute('aria-label',open?'Fırça boyutlarını kapat':'Fırça boyutlarını aç');brushToggle.classList.toggle('active',open);});
document.querySelectorAll('[data-brush]').forEach(btn=>btn.addEventListener('click',()=>{const size=Number(btn.dataset.brush),count=Number(account?.pixelsPlaced||0);if(!account?.owner&&account?.role!=='admin'&&((size===3&&count<10000)||(size===5&&count<50000))){toast(`${size===3?'3×3 için 10.000':'5×5 için 50.000'} piksel yerleştirmen gerekiyor.`);return;}brushSize=size;updateBrushOptions();brushPicker.hidden=true;brushToggle?.setAttribute('aria-expanded','false');brushToggle?.classList.remove('active');brushToggle?.setAttribute('aria-label','Fırça boyutlarını aç');}));
document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => {
  document.getElementById(button.dataset.close).classList.remove('open');
  if (button.dataset.close === 'chatPanel') { chatOpen = false; document.getElementById('chatToggle').classList.remove('active'); }
  if (button.dataset.close === 'palettePanel') document.getElementById('paletteToggle').classList.remove('active');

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
  const root=document.getElementById('chatMessages'); const line=document.createElement('div'); line.className='chat-line';
  let avatar;if(message.avatar){avatar=document.createElement('img');avatar.src=message.avatar;avatar.alt='';avatar.className='chat-avatar';}else{avatar=document.createElement('span');avatar.className='chat-avatar';avatar.textContent=(message.name||'?').charAt(0).toUpperCase();}
  const body=document.createElement('div');body.className='chat-body';const meta=document.createElement('div');meta.className='chat-meta';const name=document.createElement('strong');name.textContent=message.name||'Oyuncu';name.className='chat-name-font-'+(message.font||'default')+' chat-profile-link';name.title='Profili görüntüle';name.addEventListener('click',()=>openPublicProfile(message.username||message.name));if(message.owner){const tag=document.createElement('span');tag.className='chat-owner-tag';tag.textContent='OWNER';meta.append(name,tag);}else meta.append(name);
  const time=document.createElement('time');time.textContent=new Date(message.time||Date.now()).toLocaleTimeString('tr-TR',{hour:'2-digit',minute:'2-digit'});meta.append(time);
  if(message.replyTo){const quote=document.createElement('div');quote.className='chat-quote';quote.textContent=`↳ ${message.replyTo.name}: ${message.replyTo.message}`;body.append(quote);}
  const textNode=document.createElement('p');textNode.textContent=message.message||'';body.append(meta,textNode);
  if(message.accountId!==account?.id){const actions=document.createElement('div');actions.className='chat-actions';const reply=document.createElement('button');reply.textContent='Yanıtla';reply.addEventListener('click',()=>{replyToId=message.id;const preview=document.getElementById('replyPreview');preview.hidden=false;preview.textContent=`${message.name} adlı kişiye yanıt veriliyor: ${message.message.slice(0,55)} `;const cancel=document.createElement('button');cancel.textContent='×';cancel.addEventListener('click',clearReply);preview.append(cancel);document.getElementById('chatInput').focus();});const report=document.createElement('button');report.className='report';report.textContent='Bildir';report.addEventListener('click',()=>{if(!isLoggedIn){openAuth();return;}if(confirm('Bu sohbet mesajını moderatöre bildirmek istiyor musun?'))socket.emit('chat:report',{messageId:message.id,reason:'Uygunsuz sohbet mesajı'});});actions.append(reply,report);body.append(actions);}
  line.append(avatar,body);root.append(line);while(root.children.length>150)root.removeChild(root.firstChild);root.scrollTop=root.scrollHeight;
  if(!chatOpen&&message.accountId!==account?.id){chatUnread++;document.getElementById('chatUnread').hidden=false;}
}
function clearReply(){replyToId=null;const p=document.getElementById('replyPreview');p.hidden=true;p.replaceChildren();}

document.getElementById('chatForm').addEventListener('submit', event => {
  event.preventDefault();
  const input = document.getElementById('chatInput');
  const message = input.value.trim();
  if (!message) return;
  if (!isLoggedIn) { openAuth(); toast('Sohbet için giriş yapmalısın.'); return; }
  socket.emit('chat:send', {message,replyTo:replyToId});
  input.value = ''; clearReply();
});

function updateLeaderboard(items) {
  const root = document.getElementById('leaderboard');
  if (!root) return;
  root.replaceChildren();
  if (!items || !items.length) {
    const empty = document.createElement('div'); empty.className = 'system-message'; empty.textContent = 'İlk pikselleri yerleştir, liderlik tablosuna gir!'; root.append(empty); return;
  }
  items.forEach((item, index) => {
    const row = document.createElement('div'); row.className = 'leader-row';
    const rank = document.createElement('span'); rank.className = 'leader-rank'; rank.textContent = String(index + 1).padStart(2, '0');
    const avatar = document.createElement('span'); avatar.className = 'leader-avatar'; avatar.textContent = (item.name || '?').charAt(0).toUpperCase();
    const name = document.createElement('span'); name.className = 'leader-name chat-profile-link'; name.textContent = item.name; name.title = 'Profili görüntüle'; name.addEventListener('click', () => openPublicProfile(item.name));
    const score = document.createElement('strong'); score.className = 'leader-score'; score.textContent = Number(item.count || 0).toLocaleString('tr-TR');
    row.append(rank, avatar, name, score); root.append(row);
  });
}

function pointerDistance(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
canvas.addEventListener('pointerdown',event=>{
  canvas.setPointerCapture(event.pointerId);pointerMap.set(event.pointerId,{x:event.clientX,y:event.clientY});drawCancelled=false;
  if(rbMode){if(pointerMap.size===1){const r=canvas.getBoundingClientRect(),pt=screenToWorld(event.clientX-r.left,event.clientY-r.top);rbSelection={x1:pt.x,y1:pt.y,x2:pt.x,y2:pt.y};panState={id:event.pointerId,startX:event.clientX,startY:event.clientY,lastX:event.clientX,lastY:event.clientY,moved:false,rb:true};draw();}return;}
  if(templateMoveMode){
    if(pointerMap.size===1){templateDrag={id:event.pointerId,startX:event.clientX,startY:event.clientY,worldX:activeTemplate.x,worldY:activeTemplate.y};}
    else if(pointerMap.size===2){templateDrag=null;const pts=[...pointerMap.values()];templateAdjustPinch={distance:Math.max(1,pointerDistance(pts[0],pts[1])),width:activeTemplate.width,height:activeTemplate.height,centerX:activeTemplate.x+activeTemplate.width/2,centerY:activeTemplate.y+activeTemplate.height/2};}
    return;
  }
  if(pointerMap.size===1){
    panState={id:event.pointerId,startX:event.clientX,startY:event.clientY,lastX:event.clientX,lastY:event.clientY,moved:Boolean(pencilMode),painting:Boolean(pencilMode)};pinchState=null;
    if(pencilMode){const r=canvas.getBoundingClientRect();placeAt(event.clientX-r.left,event.clientY-r.top);}
  }
  else if(pointerMap.size===2){drawCancelled=true;const points=[...pointerMap.values()];const rect=canvas.getBoundingClientRect();const cx=(points[0].x+points[1].x)/2-rect.left,cy=(points[0].y+points[1].y)/2-rect.top;pinchState={distance:Math.max(1,pointerDistance(points[0],points[1])),zoom:camera.zoom,anchor:screenToWorld(cx,cy),moved:true};panState=null;}
});
canvas.addEventListener('pointermove',event=>{
  if(!pointerMap.has(event.pointerId))return;pointerMap.set(event.pointerId,{x:event.clientX,y:event.clientY});
  if(rbMode&&panState?.rb&&panState.id===event.pointerId&&rbSelection){const r=canvas.getBoundingClientRect(),pt=screenToWorld(event.clientX-r.left,event.clientY-r.top);rbSelection.x2=pt.x;rbSelection.y2=pt.y;const apply=document.getElementById('rbApply');if(apply)apply.hidden=false;const hint=document.getElementById('rbHint');if(hint)hint.textContent=`${Math.abs(rbSelection.x2-rbSelection.x1)+1} × ${Math.abs(rbSelection.y2-rbSelection.y1)+1} hücre`;draw();return;}
  if(templateMoveMode){
    if(pointerMap.size>=2&&templateAdjustPinch){const pts=[...pointerMap.values()].slice(0,2);const dist=Math.max(1,pointerDistance(pts[0],pts[1]));const scale=dist/templateAdjustPinch.distance;activeTemplate.width=Math.max(8,Math.min(2048,Math.round(templateAdjustPinch.width*scale)));activeTemplate.height=Math.max(8,Math.min(2048,Math.round(templateAdjustPinch.height*scale)));activeTemplate.x=Math.max(0,Math.round(templateAdjustPinch.centerX-activeTemplate.width/2));activeTemplate.y=Math.max(0,Math.round(templateAdjustPinch.centerY-activeTemplate.height/2));draw();}
    else if(templateDrag&&templateDrag.id===event.pointerId){activeTemplate.x=Math.max(0,Math.floor(templateDrag.worldX+(event.clientX-templateDrag.startX)/camera.zoom));activeTemplate.y=Math.max(0,Math.floor(templateDrag.worldY+(event.clientY-templateDrag.startY)/camera.zoom));draw();}
    return;
  }
  if(pointerMap.size>=2&&pinchState){drawCancelled=true;const pts=[...pointerMap.values()].slice(0,2);const rect=canvas.getBoundingClientRect();const cx=(pts[0].x+pts[1].x)/2-rect.left,cy=(pts[0].y+pts[1].y)/2-rect.top;const dist=Math.max(1,pointerDistance(pts[0],pts[1]));camera.zoom=Math.max(.004,Math.min(8,pinchState.zoom*dist/pinchState.distance));camera.x=pinchState.anchor.x-(cx-canvas.clientWidth/2)/camera.zoom;camera.y=pinchState.anchor.y-(cy-canvas.clientHeight/2)/camera.zoom;draw();requestViewport();return;}
  if(!panState||panState.id!==event.pointerId)return;const dx=event.clientX-panState.lastX,dy=event.clientY-panState.lastY;
  if(Math.abs(event.clientX-panState.startX)+Math.abs(event.clientY-panState.startY)>5)panState.moved=true;
  if(pencilMode&&!drawCancelled){if(panState.moved){panState.painting=true;const r=canvas.getBoundingClientRect();placeAt(event.clientX-r.left,event.clientY-r.top);}}
  else if(panState.moved){camera.x-=dx/camera.zoom;camera.y-=dy/camera.zoom;camera.x=Math.max(0,Math.min(WORLD_SIZE,camera.x));camera.y=Math.max(0,Math.min(WORLD_SIZE,camera.y));draw();requestViewport();}
  panState.lastX=event.clientX;panState.lastY=event.clientY;
});
canvas.addEventListener('pointerup',event=>{
  const wasTap=pointerMap.size===1&&panState&&panState.id===event.pointerId&&!panState.moved;const rect=canvas.getBoundingClientRect();pointerMap.delete(event.pointerId);
  if(rbMode&&panState?.rb&&panState.id===event.pointerId){panState=null;if(rbSelection){const apply=document.getElementById('rbApply');if(apply)apply.hidden=false;}draw();return;}
  if(templateMoveMode){templateDrag=null;templateAdjustPinch=null;if(pointerMap.size===1){const[id,pt]=[...pointerMap.entries()][0];templateDrag={id,startX:pt.x,startY:pt.y,worldX:activeTemplate.x,worldY:activeTemplate.y};}return;}
  if(wasTap&&!drawCancelled)placeAt(event.clientX-rect.left,event.clientY-rect.top);if(pointerMap.size===1){const[id,pt]=[...pointerMap.entries()][0];panState={id,startX:pt.x,startY:pt.y,lastX:pt.x,lastY:pt.y,moved:true};pinchState=null;}else if(pointerMap.size===0){panState=null;pinchState=null;drawCancelled=false;}
});
canvas.addEventListener('pointercancel',event=>{if(rbMode&&panState?.rb){rbSelection=null;panState=null;const apply=document.getElementById('rbApply');if(apply)apply.hidden=true;draw();}if(templateMoveMode){templateDrag=null;templateAdjustPinch=null;}pointerMap.delete(event.pointerId);drawCancelled=true;if(pointerMap.size<2)pinchState=null;if(pointerMap.size===0)panState=null;});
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
  pixelChunks.clear();
  document.getElementById('pixelCount').textContent = Number(data.totalPixels || 0).toLocaleString('tr-TR');
});
socket.on('world:overview', list => { (list || []).forEach(addPixel); draw(); });
socket.on('viewport:data', data => { (data.pixels || []).forEach(addPixel); draw(); });
socket.on('pixel:placed', pixel => { addPixel(pixel); draw(); });
socket.on('pixels:placed', list => { (list || []).forEach(addPixel); draw(); });
socket.on('pixel:removed', point => { removePixel(point.x, point.y); draw(); });
socket.on('pixels:reset-area', area => { for (const pixel of [...pixels.values()]) if(pixel.x>=area.x1&&pixel.x<=area.x2&&pixel.y>=area.y1&&pixel.y<=area.y2) removePixel(pixel.x,pixel.y); draw(); });
socket.on('pixel:accepted', data => {
  const pending=pendingPaints.get(data.requestId);if(pending)pendingPaints.delete(data.requestId);
  energy = Number(data.energy ?? Math.max(0, energy - 0.5)); energyUpdatedAt = Number(data.energyUpdatedAt || Date.now());
  if(account){account.pixelsPlaced=Math.max(Number(account.pixelsPlaced||0),Number(data.pixelsPlaced||0));account.level=Math.floor(account.pixelsPlaced/100)+1;account.brushSize=Number(data.brushSize||1);updateBrushOptions();}
  updateEnergyUI();
});
socket.on('pixel:rejected', data => {
  const pending=pendingPaints.get(data.requestId);
  if(pending){
    for(const key of pending.keys){const optimistic=pendingOptimistic.get(key);if(optimistic?.requestId===data.requestId&&pixels.get(key)===optimistic){const previous=pending.previousPixels?.[key];if(previous)addPixel(previous);else removePixel(optimistic.x,optimistic.y);pendingOptimistic.delete(key);}}
    pendingPaints.delete(data.requestId);
    if(account)account.pixelsPlaced=Math.max(0,Number(account.pixelsPlaced||0)-pending.count);
    const worldCount=document.getElementById('pixelCount');if(worldCount&&pending.newPixels)worldCount.textContent=Math.max(0,Number(worldCount.textContent.replace(/\./g,''))-pending.newPixels).toLocaleString('tr-TR');
    updateBrushOptions();
  }
  draw();
  if (Number.isFinite(Number(data.energy))) { energy = Number(data.energy); energyUpdatedAt = Date.now(); updateEnergyUI(); }
  if (data.reason === 'auth') openAuth();
  if(data.reason!=='rate')toast(data.message || 'Piksel yerleştirilemedi.');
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
socket.on('energy:update', data => { energy = Number(data.energy ?? 0); energyUpdatedAt = Number(data.energyUpdatedAt || Date.now()); if(account&&typeof data.infinite==='boolean')account.infiniteEnergy=data.infinite; updateEnergyUI(); });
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

window.addEventListener('pageshow', () => { if (savedToken) restoreSession(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && savedToken) restoreSession();
});
if(localStorage.getItem('pixel-theme')==='newyear')localStorage.setItem('pixel-theme','mint');
if(!localStorage.getItem('pixel-theme'))localStorage.setItem('pixel-theme','mint');
document.body.dataset.theme=localStorage.getItem('pixel-theme');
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
