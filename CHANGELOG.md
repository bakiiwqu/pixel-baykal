# PixelBaykal 7.17.7

- Harita pikselleri 256x256 dolu parça bitmap önbelleğiyle çizilir; zoom ve kaydırmada her piksel için tekrar ayrı çizim komutu üretilmez.
- Piksel ekleme/silme işlemi yalnızca ilgili parçanın önbelleğini geçersiz kılar.
- Mobil canvas çözünürlük çarpanı 1.5 ile sınırlandırılarak yakınlaştırma sırasında GPU/CPU çizim yükü azaltılır.
- Kara haritası karo önbelleğinin kapasitesi artırıldı.
