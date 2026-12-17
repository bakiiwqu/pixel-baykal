# PixelBaykal 4.0

PixelBaykal, herkesin aynı dünya haritası üzerinde piksel yerleştirdiği gerçek zamanlı çok oyunculu bir web uygulamasıdır.

## Özellikler
- Equirectangular dünya haritası, kıta silüetleri ve deniz üzerinde piksel yerleştirmeyi engelleyen sunucu doğrulaması
- Renk seçip karaya dokunarak doğrudan piksel yerleştirme
- Socket.IO ile canlı piksel güncellemeleri ve çevrimiçi oyuncu sayısı
- PostgreSQL/Neon üzerinde hesap, oturum, piksel ve sohbet geçmişi saklama
- Kullanıcı profilleri ve sıkıştırılmış profil fotoğrafı yükleme
- Kalıcı global sohbet geçmişi, liderlik tablosu, piksel geri alma ve moderasyon raporları
- Mobil uyumlu sade arayüz

## Çalıştırma
Node.js 18 veya üzeri gerekir.

```bash
npm install
npm start
```

Tarayıcı: `http://localhost:3000`

## Render + Neon
Render Web Service ayarları:
- Build Command: `npm install`
- Start Command: `npm start`
- Root Directory: boş
- Environment: `DATABASE_URL` = Neon PostgreSQL connection string
- `ADMIN_USERNAME` = moderatör/yönetici olacak kullanıcı adı (opsiyonel)

Neon bağlantısı SSL üzerinden kullanılır. İlk açılışta `pixel_world_store` tablosu otomatik oluşturulur. Sohbet geçmişi `chat.json` anahtarıyla PostgreSQL'e yazılır; mesaj, veritabanı kaydı tamamlanmadan diğer oyunculara yayınlanmaz.

## Güncelleme notu
Önceki sürümde kullanılan `pixel-token` yerel oturum anahtarı korunmuştur. Var olan hesaplar ve piksel kayıtları aynı PostgreSQL veritabanında kalır. `land.js` ve `public/land-data.js` aynı kara sınırlarını kullanır; sunucu son kararı verir.
