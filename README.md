# Pixel Dünya 3.1

Hesaplı, gerçek zamanlı ortak piksel dünyası. Node.js + Express + Socket.IO kullanır. Yerel kullanımda JSON dosyalarıyla çalışır; `DATABASE_URL` verilirse hesapları, oturumları, raporları ve piksel haritasını PostgreSQL üzerinde kalıcı saklar.

## Yerel çalıştırma

Node.js 18 veya üzeri gerekir.

```bash
npm install
npm start
```

Tarayıcıdan `http://localhost:3000` adresini aç.

## Ücretsiz yayınlama: Render + Neon

Ücretsiz planlar değişebilir. Render Free sunucusu boşta kaldığında uykuya geçebilir; ilk ziyaretin açılması biraz zaman alabilir. Neon'un ücretsiz PostgreSQL planı veritabanı depolaması içindir. Her iki sağlayıcının güncel limitlerini hesap açarken kontrol et.

### 1. PostgreSQL veritabanı oluştur

1. https://neon.tech/ adresine girip hesap aç.
2. Yeni bir PostgreSQL projesi oluştur.
3. Dashboard içinden bağlantı adresini (connection string) kopyala. Bu adresi kimseyle paylaşma.

### 2. Projeyi GitHub'a yükle

1. https://github.com/ adresinde yeni bir repository oluştur.
2. Bu ZIP içindeki dosyaları repository'nin ana dizinine yükle. `server.js`, `package.json` ve `public` klasörü doğrudan kökte olmalı.
3. `node_modules` klasörü yükleme. `data` klasöründeki yerel JSON dosyaları da yüklenmek zorunda değil.

### 3. Render Web Service oluştur

1. https://render.com/ adresine gir.
2. GitHub hesabını bağla ve Pixel Dünya repository'sini seç.
3. **New + → Web Service** seç.
4. Ayarlar:
   - Runtime: `Node`
   - Build Command: `npm install`
   - Start Command: `npm start`
   - Instance Type: `Free`
5. Environment Variables bölümüne şunları ekle:
   - `DATABASE_URL` = Neon'dan kopyaladığın PostgreSQL bağlantı adresi
   - `ADMIN_USERNAME` = yönetici olacak kullanıcı adın (oyunda kaydolacağın adla aynı olmalı)
6. Deploy işlemini başlat.

### 4. Siteyi aç

Render'ın verdiği `https://...onrender.com` adresini aç. İlk açılışta ücretsiz sunucu uykudan çıkarken beklemek gerekebilir.

## Yönetici paneli

`https://SENIN-SITE-ADRESIN/admin.html` adresini aç. `ADMIN_USERNAME` olarak belirlediğin kullanıcı adıyla kayıt olup giriş yapınca raporları yönetebilirsin.

## Önemli notlar

- `DATABASE_URL` olmadan uygulama yerel JSON dosyalarını kullanır. Render'ın ücretsiz sunucusunda bu dosyalar kalıcı depolama garantisi vermez.
- `DATABASE_URL` ayarlandığında uygulama PostgreSQL'den verileri açılışta yükler ve değişiklikleri veritabanına yazar.
- İlk dağıtımda veritabanı boşsa uygulama mevcut yerel JSON verilerini başlangıç verisi olarak aktarır (varsa).
- PostgreSQL bağlantı adresini, şifreleri veya yönetici bilgilerini herkese açık paylaşma.
- Bu paket, sohbeti ve oyun özelliklerini sağlar; gerçek çok oyunculu trafik arttıkça veritabanı ve hosting planı yükseltilmesi gerekebilir.
