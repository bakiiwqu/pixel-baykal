# PixelBaykal 7.17.12

- Zoom seviyesinden bağımsız olarak bellekte yüklü piksellerin çizimi korundu; uzaklaştırınca piksel katmanı gizlenmiyor.
- Piksel kenarları için stroke çizimi kaldırıldı; komşu renkli pikseller aynı yuvarlanmış ekran sınırlarını kullanarak şeffaf çizgi/seam üretmiyor.
- Önceden açık kalmış piksel ızgara kenarlıkları bir kez kapatıldı; kullanıcı Ayarlar üzerinden tekrar açabilir.
- Görünen alan dışındaki yüklenmiş chunk'lar taranmıyor; mevcut piksel verisi zoom sırasında silinmiyor.
