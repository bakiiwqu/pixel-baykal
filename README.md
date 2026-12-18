# PixelBaykal 7.9

PixelBaykal is a real-time collaborative pixel canvas using a geographic world map.

## Features

- Geographic coastline outlines with land-only pixel placement (checked by both browser and server).
- Pan, pinch zoom, mouse-wheel zoom, center-map control, and direct tap-to-place after choosing a color.
- Neon/PostgreSQL persistence for world pixels, accounts, sessions, moderation reports, and global chat history.
- Persistent global chat, player leaderboard, account login/registration, and profile avatar upload.
- JSON API responses for errors and a `/health` endpoint. The web process starts before the database connection is ready and retries PostgreSQL in the background, avoiding an application-process exit on a temporary database outage.

## Local run

1. Install Node.js 18 or newer.
2. Run `npm install`.
3. Set `DATABASE_URL` to a PostgreSQL connection string for persistent storage. Without it, the app uses local JSON files in `data/` (local files may be ephemeral on hosted platforms).
4. Optionally set `ADMIN_USERNAME` to the account name that should receive the moderation role.
5. Run `npm start` and open `http://localhost:3000`.

## Render deployment

- Build command: `npm install`
- Start command: `npm start`
- Root directory: empty
- Environment variable: `DATABASE_URL` = the existing Neon connection string
- Optional environment variable: `ADMIN_USERNAME` = desired moderator account username
- Health check path: `/health`

Keep the existing Neon project and the `pixel_world_store` table. The application reuses the existing JSON document keys (`state.json`, `accounts.json`, `sessions.json`, `reports.json`) and adds `chat.json` if it does not exist. Do not delete the Neon database or table when upgrading.

## PixelBaykal 7.9

- Winter Fest 2027 arayüzü baştan tasarlandı: kutup ışığı tonları, kar katmanları, yılbaşı ışıkları ve yenilenmiş paneller.
- Harita okyanusu temaya göre koyu buz mavisi gradyan, kara alanları ise soğuk kar tonları kullanır.
- Tema değiştirilince harita anında yeniden çizilir; mevcut hesap ve Neon verileri korunur.

## Upgrade note

Upload the contents of this folder into the existing GitHub repository, preserving the `public/` folder. Do not create a new Render service and do not replace the existing `DATABASE_URL` value. Existing world pixels, accounts, and sessions stored in the existing Neon table are retained.

## Map data

The coastline and inland-water polygons are derived from GSHHG-compatible Basemap geography data, simplified for browser delivery. This is a geographic canvas, not a political-boundary map. Small islands and extremely narrow coastal features may be generalized at this scale.


## PixelBaykal 6.0

- Oyuncu enerjisi: 500 maksimum, 2 saniyede +1, her pikselde -0.5. Enerji sunucu tarafında hesaplanır ve hesap kaydında saklanır.
- Kalem modu: dokunup sürükleyerek kara üzerinde çizim.
- Geri alma özelliği kaldırıldı.
- Profil: avatar, banner, takma ad ve 160 karakter açıklama.
- Hesaplar, oturumlar, pikseller ve sohbet `DATABASE_URL` tanımlıysa Neon PostgreSQL'de saklanır.

### Kalıcı hesaplar için önemli
Render servisinin Environment Variables bölümünde `DATABASE_URL` mutlaka Neon PostgreSQL bağlantı adresi olmalıdır. Bu değişken yoksa uygulama yerel dosya deposuna düşer; Render'ın geçici diskinde tutulan hesaplar yeniden dağıtımda kaybolabilir. Var olan `DATABASE_URL` değerini güncelleme sırasında değiştirmeyin ve Neon'daki `pixel_world_store` tablosunu silmeyin.


## PixelBaykal 6.3

- Energy: 500 maximum, 0.5 energy per placed pixel, +1 energy every 2 seconds.
- Accounts connected from the same public IP share a server-side energy pool. Only a SHA-256 IP hash is stored; raw IP addresses are not saved in account records.
- Brush sizes: 1x1 by default, 3x3 after 10,000 placements, 5x5 after 50,000 placements. Brush placement is validated cell-by-cell against land polygons on the server.
- Two-finger pinch zoom cancels drawing for that gesture.
- Chat supports replies and reports. Five messages within eight seconds trigger a 60-second mute; a repeated burst triggers a 24-hour suspension.
- The account whose login username is `baki` is treated as Owner. Owner-only profile background and avatar frame presets are stored in the existing accounts document.
- Existing Neon storage keys are retained. New `energy-pools.json` storage is added without dropping previous tables or documents.

After deploying, keep the existing Render `DATABASE_URL` unchanged. The app uses the existing `pixel_world_store` table and adds a new JSONB key for shared energy pools.
