# wwebjs-sound-sticker

🇬🇧 [Read in English](README.md)

**Stiker bersuara untuk [whatsapp-web.js](https://github.com/pedroslopez/whatsapp-web.js)**: stiker animasi yang
memutar audio saat diketuk.

> **Eksperimental.** Bergantung pada internal WhatsApp Web yang tidak publik dan sering berubah.
> Lihat [Status](#status) untuk apa saja yang sudah terverifikasi.

## Cara kerja

Stiker bersuara adalah `StickerMessage` biasa yang membawa `AudioMessage` lengkap di **protobuf field 26**
(temuan dari [whatsapp-sound-sticker-bot](https://github.com/DavidRamirez206/whatsapp-sound-sticker-bot)).

1. FFmpeg membuat WebP animasi (≤ 500 KB) dan audio Ogg/Opus dengan durasi persis sama.
2. Di dalam halaman WhatsApp Web, audio diunggah seperti voice note. Jika spec `StickerMessage` belum mengenal
   field 26, field itu ditambahkan (build terbaru sudah punya, bernama `audioMessage`).
3. Saat stiker dikirim lewat `client.sendMessage(..., { sendMediaAsSticker: true })`, objek audio disisipkan ke
   `stickerMessage` yang keluar. Setelah itu semua hook dilepas.
4. Hasilnya `audioEmbedded: true | false`, jadi stiker yang terkirim tanpa suara tidak lolos diam-diam.

## Kebutuhan

- Node.js **22.12+**
- FFmpeg dan FFprobe dengan `libwebp` dan `libopus` (di `PATH`, atau set `FFMPEG_PATH` / `FFPROBE_PATH`)
- Akun WhatsApp yang siap dikorbankan (lihat [Peringatan](#peringatan))

## Instalasi

```bash
git clone https://github.com/impotter/wwebjs-sound-sticker.git
cd wwebjs-sound-sticker
npm install
```

## Mulai cepat

```bash
node probe.js        # login (QR), menulis probe-report.json, tidak mengirim apa pun
node bot.example.js  # kirim video bersuara dengan caption !a ke akun yang tertaut
```

Di bot Anda sendiri:

```js
const { buildSoundSticker, sendSoundSticker } = require('./sound-sticker');

const made = await buildSoundSticker('/path/video.mp4', workDir);        // sticker.webp + audio.ogg
const { audioEmbedded } = await sendSoundSticker(client, chatId, made);  // upload + kirim
```

`sendSoundSticker` menerima `{ quotedMessageId }` sebagai argumen terakhir. Stiker bersuara dikirim satu per satu
(panggilan diantrekan) karena hook diaktifkan secara global selama satu stiker dikirim.

### Opsi

`buildSoundSticker(video, workDir, options)` menerima:

| Opsi | Bawaan | Arti |
| --- | --- | --- |
| `fit` | `'crop'` | Cara video dibuat 1:1 (512×512). `'crop'` memotong bagian tengah menjadi persegi penuh; `'pad'` mempertahankan seluruh gambar dengan pinggiran transparan. |
| `prefer` | `'smooth'` | `'smooth'` mendahulukan jumlah frame (gambar sedikit lebih lembut); `'sharp'` gambar lebih tajam dengan fps lebih rendah. |
| `maxFps` | `30` | Frame rate tertinggi. Fps selalu hasil bagi rata dari fps video asli (30 fps → 30, 15, 10, 7.5, …) agar gerakan tidak patah-patah. |
| `maxSeconds` | `25` | Durasi maksimum. Klip lebih pendek mendapat fps lebih tinggi dalam batas 500 KB. |
| `maxFrames` | `250` | Batas jumlah frame per stiker (stiker terlalu panjang tersendat di HP). |
| `maxStickerBytes` | `512000` | Batas ukuran stiker WhatsApp. |
| `audioKbps` | `32` | Bitrate Opus. |

## Status

| Tahap | Keadaan |
| --- | --- |
| Pipeline video → WebP + Opus, validasi | Diuji unit (`npm test`) |
| Pencarian spec lewat `MessageSpec` (sub-spec lazy) | Berfungsi di WhatsApp Web `2.3000.1056350660` dengan whatsapp-web.js `1.34.8` |
| Upload audio dan penyisipan ke stiker keluar | Berfungsi di build itu (`audioEmbedded: true`) |
| Pemutaran di HP penerima | Bergantung pada versi WhatsApp penerima (peluncuran bertahap) |

## Kalau gagal

| Gejala | Artinya | Langkah |
| --- | --- | --- |
| `spec patch failed: StickerMessage spec not found` | spec bernama lain di build WhatsApp Web Anda | jalankan `node probe.js`, buka issue dengan `probe-report.json` |
| `spec patch failed: ... frozen/read-only` | spec tidak bisa diubah | sama seperti di atas |
| `unexpected upload result, keys: ...` | hasil unggahan berbentuk lain | buka issue dengan pesan error lengkap |
| `audioEmbedded: false` | hook tidak melihat stiker yang keluar | jalankan `node probe.js`, buka issue |
| terkirim dan `audioEmbedded: true`, tapi tanpa ikon suara | WhatsApp penerima mungkin belum mendukung | tes di HP dengan WhatsApp terbaru |
| `TimeoutError: Waiting failed: 30000ms` saat start | whatsapp-web.js usang untuk WhatsApp Web saat ini | `npm install whatsapp-web.js@latest`, hapus `.wwebjs_auth`, coba lagi |

`probe-report.json` hanya berisi nama modul dan bentuk spec, bukan data pribadi.

## Peringatan

- Proyek tidak resmi. whatsapp-web.js mengotomasi WhatsApp Web, yang bisa melanggar Ketentuan Layanan WhatsApp.
  **Akun Anda bisa diblokir.** Pakai nomor cadangan.
- Jangan menyimpan video orang lain. `bot.example.js` menghapus setiap video setelah diproses; pertahankan itu.
- Tidak berafiliasi dengan atau didukung oleh WhatsApp maupun Meta.

## Pengembangan

```bash
npm test
```

## Lisensi

[MIT](LICENSE). Pipeline FFmpeg di `lib/media/` diadaptasi dari
[whatsapp-sound-sticker-bot](https://github.com/DavidRamirez206/whatsapp-sound-sticker-bot) (MIT);
lisensinya ada di [THIRD-PARTY-LICENSE.txt](THIRD-PARTY-LICENSE.txt).
