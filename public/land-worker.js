'use strict';

importScripts('/land-data.js?v=6.8.0');

const WORLD_SIZE = 65536;
const LAND_TILE_CELLS = 256;
const LAND_INDEX_CELL = 4096;
const LAND_INDEX_GRID = Math.ceil(WORLD_SIZE / LAND_INDEX_CELL);
const LAND = self.PIXELBAYKAL_LAND || [];
const LAKES = self.PIXELBAYKAL_LAKES || [];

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

function buildSpatialIndex(items) {
  const index = new Map();
  items.forEach((item, itemIndex) => {
    const minGX = Math.max(0, Math.min(LAND_INDEX_GRID - 1, Math.floor(item.minX / LAND_INDEX_CELL)));
    const maxGX = Math.max(0, Math.min(LAND_INDEX_GRID - 1, Math.floor(Math.min(WORLD_SIZE - 1, item.maxX) / LAND_INDEX_CELL)));
    const minGY = Math.max(0, Math.min(LAND_INDEX_GRID - 1, Math.floor(item.minY / LAND_INDEX_CELL)));
    const maxGY = Math.max(0, Math.min(LAND_INDEX_GRID - 1, Math.floor(Math.min(WORLD_SIZE - 1, item.maxY) / LAND_INDEX_CELL)));
    for (let gy = minGY; gy <= maxGY; gy++) for (let gx = minGX; gx <= maxGX; gx++) {
      const key = `${gx}:${gy}`;
      let bucket = index.get(key);
      if (!bucket) index.set(key, bucket = []);
      bucket.push(itemIndex);
    }
  });
  return index;
}

function pathsForTile(items, index, minX, minY, maxX, maxY) {
  const minGX = Math.max(0, Math.min(LAND_INDEX_GRID - 1, Math.floor(minX / LAND_INDEX_CELL)));
  const maxGX = Math.max(0, Math.min(LAND_INDEX_GRID - 1, Math.floor(Math.min(WORLD_SIZE - 1, maxX) / LAND_INDEX_CELL)));
  const minGY = Math.max(0, Math.min(LAND_INDEX_GRID - 1, Math.floor(minY / LAND_INDEX_CELL)));
  const maxGY = Math.max(0, Math.min(LAND_INDEX_GRID - 1, Math.floor(Math.min(WORLD_SIZE - 1, maxY) / LAND_INDEX_CELL)));
  const ids = new Set();
  for (let gy = minGY; gy <= maxGY; gy++) for (let gx = minGX; gx <= maxGX; gx++) {
    const bucket = index.get(`${gx}:${gy}`);
    if (bucket) for (const id of bucket) ids.add(id);
  }
  const result = [];
  for (const id of [...ids].sort((a, b) => a - b)) {
    const item = items[id];
    if (item.maxX < minX || item.minX > maxX || item.maxY < minY || item.minY > maxY) continue;
    result.push(item);
  }
  return result;
}

const landPaths = LAND.map(makeWorldPath);
const lakePaths = LAKES.map(makeWorldPath);
const landIndex = buildSpatialIndex(landPaths);
const lakeIndex = buildSpatialIndex(lakePaths);

self.onmessage = event => {
  const request = event.data || {};
  if (request.type !== 'tile') return;
  const { key, tx, ty, cellWorld, tileCells = LAND_TILE_CELLS } = request;
  try {
    const tileWorldSize = tileCells * cellWorld;
    const tileMinX = tx * tileWorldSize;
    const tileMinY = ty * tileWorldSize;
    const tileMaxX = tileMinX + tileWorldSize;
    const tileMaxY = tileMinY + tileWorldSize;
    const canvas = new OffscreenCanvas(tileCells, tileCells);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('OffscreenCanvas context unavailable');
    ctx.setTransform(1 / cellWorld, 0, 0, 1 / cellWorld, -tileMinX / cellWorld, -tileMinY / cellWorld);
    ctx.fillStyle = '#ffffff';
    for (const item of pathsForTile(landPaths, landIndex, tileMinX, tileMinY, tileMaxX, tileMaxY)) {
      ctx.fill(item.path);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = Math.max(1, cellWorld * 1.8);
      ctx.lineJoin = 'round';
      ctx.stroke(item.path);
    }
    ctx.globalCompositeOperation = 'destination-out';
    for (const item of pathsForTile(lakePaths, lakeIndex, tileMinX, tileMinY, tileMaxX, tileMaxY)) ctx.fill(item.path);

    const imageData = ctx.getImageData(0, 0, tileCells, tileCells);
    const data = imageData.data;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 0) {
        data[i] = 255;
        data[i + 1] = 255;
        data[i + 2] = 255;
        data[i + 3] = 255;
      }
    }
    ctx.putImageData(imageData, 0, 0);
    const bitmap = canvas.transferToImageBitmap();
    self.postMessage({ type: 'tile', key, bitmap }, [bitmap]);
  } catch (error) {
    self.postMessage({ type: 'tile-error', key, error: String(error && error.message || error) });
  }
};
