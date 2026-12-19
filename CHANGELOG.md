# PixelBaykal 7.17.9

- Zoom sırasında her karede tüm indirilmiş piksel parçalarını tarama kaldırıldı; yalnızca ekranın görünen parça koordinatları sorgulanıyor.
- Görünür alanın dışındaki önceden indirilmiş piksel parçaları önbellekten temizleniyor; bekleyen çizimler korunuyor.
- Ekran dışı 120px ön yükleme payındaki pikseller artık çizilmiyor.
- Doğal boyutu ekranda seçilemeyecek kadar küçük olan pikseller, zoom eşiğinin altında çizim döngüsüne sokulmuyor.
- Kara ve göl geometrisi 4.096 dünya hücreli uzamsal indekse alındı; her yeni karo için tüm kıyı poligonları taranmıyor.
- Yeni kıyı karoları mobilde kare başına bir adet olacak şekilde kademeli hazırlanıyor; tek karede toplu rasterizasyon kaynaklı takılma azaltıldı.
- Önceki özellikler ve Neon veritabanı bağlantı ayarları korundu.
