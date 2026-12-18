# PixelBaykal 6.2

## Hata düzeltmeleri
- Dünya haritasının görünmemesine neden olan çift kamera dönüşümü düzeltildi. Kara ve göl raster katmanları artık ekran koordinatlarında çiziliyor; pikseller ayrı dünya koordinatı katmanında çiziliyor.
- Mobil tarayıcı sekmesine geri dönüldüğünde kayıtlı oturum güvenli biçimde yeniden doğrulanıyor. Geçici ağ/502 hataları kayıtlı oturumu silmiyor; yalnızca sunucudan kesin 401 yanıtı gelirse token temizleniyor.
- Profil fotoğrafı olmayan hesaplarda soru işareti yerine görünen adın ilk harfi kullanılıyor. Misafir profillerinde banner düzenleme kontrolü gizleniyor.
- HTML, CSS ve JavaScript sürüm önbelleği 6.2.0 olarak güncellendi.

## Veri güvenliği
- Neon veritabanı şeması, hesap kayıtları, parola hashleri, oturumlar, sohbet ve piksel kayıtları değiştirilmedi veya silinmedi.
- Mevcut `DATABASE_URL` ortam değişkenini koruyun.
