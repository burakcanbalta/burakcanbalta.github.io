# burakcanbalta — kişisel site (Astro)

Makaleler `src/content/makaleler/` altındaki **klasör yapısına** göre kategorilenir. Notlar GitHub'daki **Pentest** deposundan otomatik gelir.

## Kategori ağacı nasıl çalışır
Klasör = kategori. İç içe klasör = alt kategori. Örnek:

    src/content/makaleler/
      active-directory/
        kerberos-saldirilari/
          golden-ticket.md
          silver-ticket.md
          diamond-ticket.md

Bu, sitede `Active Directory › Kerberos Saldırıları › Golden Ticket` olarak görünür; soldaki ağaçta, kategori sayfalarında ve breadcrumb'da çıkar. Yeni klasör açıp içine `.md` atman yeterli.

- Klasör adları **küçük harf, tire ile, Türkçe karaktersiz** olsun (adres olur).
- Güzel görünen ad ve açıklama için `src/data/kategoriler.json` dosyasına satır ekle (zorunlu değil; eklemezsen klasör adı güzelleştirilip kullanılır). Sıra bu dosyadaki sıradır.
- Hazır örnek: `src/content/makaleler/_ornek/` içinde Golden/Silver/Diamond Ticket taslakları var. `_` ile başlayan klasörler yayınlanmaz; yayınlamak için `_ornek/active-directory` klasörünü bir üst dizine taşı.

## Makale başlığı (frontmatter)
    ---
    title: "Golden Ticket"
    date: "2026-11-28"
    order: 1                 # kategori içindeki sıra (seri için), isteğe bağlı
    updated: "2026-12-01"    # isteğe bağlı
    tags: ["Kerberos"]
    excerpt: "Kısa özet"
    read: "10 dk"
    cover: "https://..."     # isteğe bağlı kapak / paylaşım görseli
    ---

## Yayınlama
1. GitHub'da yeni depo aç (ör. `burakcanbalta.github.io`), bu klasörü yükle.
2. Settings → Pages → **Source: GitHub Actions**.
3. Her push'ta ve her gün 05:00'te site derlenir, Pentest notları kendiliğinden güncellenir.

## Yerelde
`npm i && npm run build && npm run preview` (arama için build gerekir) · geliştirme: `npm run dev`.

## Alan adı
Pages'te Custom domain gir ve `.github/workflows/deploy.yml` içindeki `SITE_URL` değerini o adrese çevir.
