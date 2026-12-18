# PixelBaykal 6.0

## Canvas
- Added Pencil mode. Tap and drag on land to paint continuously.
- Removed undo/rollback from the interface and server socket API.
- Preserved the existing geographic land and lake polygons; both client and server reject water placements.

## Energy
- Maximum energy: 1000.
- Each pixel costs 0.5 energy.
- Energy regenerates at 1 per second, up to 1000.
- Energy is calculated and validated by the server and stored with the account.

## Player profiles
- Added editable display nickname, biography (160 characters), avatar and banner.
- Added a level indicator (one level per 100 placed pixels).
- Nickname changes also migrate the leaderboard total to the new display name.

## Persistence
- Existing account records remain in the same `pixel_world_store` PostgreSQL documents.
- New profile and energy fields are additive; old accounts default to their original username, blank bio/banner and full energy.
- Keep the same Render `DATABASE_URL` and the existing Neon project/table during updates.
