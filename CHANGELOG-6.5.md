# PixelBaykal 6.5 - World-anchored pixel map

- Replaced the screen-sized land raster with a world-coordinate-aligned pixel grid.
- Coastlines and land silhouettes are sampled onto a stable grid anchored at world coordinate (0, 0).
- Zooming in now reveals finer cells from the same geographic grid; it does not switch to a smooth/vector coastline.
- Zoomed-out levels use power-of-two aggregation to keep the full world performant while preserving grid alignment.
- Sea remains empty; land remains the base pixel layer and user-placed pixels continue to render above it.
- Server, account, energy, chat, and PostgreSQL persistence code were not changed.
