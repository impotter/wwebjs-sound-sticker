# wwebjs-sound-sticker

[![test](https://github.com/impotter/wwebjs-sound-sticker/actions/workflows/test.yml/badge.svg)](https://github.com/impotter/wwebjs-sound-sticker/actions/workflows/test.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

🇮🇩 [Baca dalam Bahasa Indonesia](README.id.md)

**Sound stickers for [whatsapp-web.js](https://github.com/pedroslopez/whatsapp-web.js)** — an animated sticker that plays audio when tapped.

> **Experimental.** This relies on WhatsApp Web internals that are not public and change often.
> See [Status](#status) for what has actually been verified.

## How it works

A sound sticker is a regular `StickerMessage` that carries a complete `AudioMessage` in protobuf field 26
(finding from [whatsapp-sound-sticker-bot](https://github.com/DavidRamirez206/whatsapp-sound-sticker-bot)).

1. FFmpeg builds an animated WebP (≤ 500 KB) and an Ogg/Opus track of exactly the same duration.
2. Inside the WhatsApp Web page, the audio is uploaded like a voice note. If the page's `StickerMessage`
   spec does not know field 26 yet, it is patched in (recent builds already include it as `audioMessage`).
3. While the sticker is sent through `client.sendMessage(..., { sendMediaAsSticker: true })`, the audio object is
   injected into the outgoing `stickerMessage`. All hooks are removed afterwards.
4. The result reports `audioEmbedded: true | false`, so a sticker that went out without sound never passes silently.

## Requirements

- Node.js **22.12+**
- FFmpeg and FFprobe with `libwebp` and `libopus` (on `PATH`, or set `FFMPEG_PATH` / `FFPROBE_PATH`)
- A WhatsApp account you can afford to lose (see [Disclaimer](#disclaimer))

## Install

```bash
git clone https://github.com/impotter/wwebjs-sound-sticker.git
cd wwebjs-sound-sticker
npm install
```

## Quick start

```bash
node probe.js        # logs in (QR), writes probe-report.json, sends nothing
node bot.example.js  # send a video with sound and the caption !a to the linked account
```

In your own bot:

```js
const { buildSoundSticker, sendSoundSticker } = require('./sound-sticker');

const made = await buildSoundSticker('/path/video.mp4', workDir);        // sticker.webp + audio.ogg
const { audioEmbedded } = await sendSoundSticker(client, chatId, made);  // upload + send
```

`sendSoundSticker` accepts `{ quotedMessageId }` as the last argument. Only one sound sticker is sent at a time
(calls are queued), because the hook is armed globally while a sticker is in flight.

### Options

`buildSoundSticker(video, workDir, options)` accepts:

| Option | Default | Meaning |
| --- | --- | --- |
| `fit` | `'crop'` | How the video is made 1:1 (512×512). `'crop'` cuts the centre to a square that fills the sticker; `'pad'` keeps the whole picture with transparent borders. |
| `prefer` | `'smooth'` | `'smooth'` keeps more frames at the cost of sharpness; `'sharp'` gives a sharper picture at a lower frame rate. |
| `maxFps` | `30` | Highest sticker frame rate. Frame rates are always even divisions of the video's own rate (30 fps → 30, 15, 10, 7.5, …) so motion stays regular. |
| `maxSeconds` | `25` | Longest clip kept. Shorter clips get higher frame rates within the 500 KB limit. |
| `maxFrames` | `250` | Upper bound for frames per sticker (long stickers stutter on phones). |
| `maxStickerBytes` | `512000` | WhatsApp's sticker size limit. |
| `audioKbps` | `32` | Opus bitrate. |

## Status

| Step | State |
| --- | --- |
| Video → WebP + Opus pipeline, validation | Unit-tested (`npm test`) |
| Spec lookup through `MessageSpec` (lazy sub-spec) | Works on WhatsApp Web `2.3000.1056350660` with whatsapp-web.js `1.34.8` |
| Audio upload and injection into the outgoing sticker | Works on that build (`audioEmbedded: true`) |
| Playback on the recipient's phone | Depends on the recipient's WhatsApp version (gradual rollout) |

## Troubleshooting

| Symptom | Meaning | What to do |
| --- | --- | --- |
| `spec patch failed: StickerMessage spec not found` | the spec lives under another name in your WhatsApp Web build | run `node probe.js` and open an issue with `probe-report.json` |
| `spec patch failed: ... frozen/read-only` | the spec cannot be modified | same as above |
| `unexpected upload result, keys: ...` | the upload result has a different shape | open an issue with the full error |
| `audioEmbedded: false` | the hook never saw the outgoing sticker | run `node probe.js`, open an issue |
| sent and `audioEmbedded: true`, but no sound icon | the recipient's WhatsApp may not support sound stickers yet | test on a phone with an up-to-date WhatsApp |
| `TimeoutError: Waiting failed: 30000ms` at start | whatsapp-web.js is outdated for the current WhatsApp Web | `npm install whatsapp-web.js@latest`, delete `.wwebjs_auth`, retry |

`probe-report.json` contains only module names and spec shapes, no personal data.

## Disclaimer

- This is an unofficial project. whatsapp-web.js automates WhatsApp Web, which can violate WhatsApp's Terms of
  Service. **Your account may be banned.** Use a spare number.
- Do not store other people's videos. `bot.example.js` deletes each video right after processing; keep it that way.
- Not affiliated with or endorsed by WhatsApp or Meta.

## Development

```bash
npm test
```

## License

[MIT](LICENSE). The FFmpeg pipeline in `lib/media/` is adapted from
[whatsapp-sound-sticker-bot](https://github.com/DavidRamirez206/whatsapp-sound-sticker-bot) (MIT);
its license is in [THIRD-PARTY-LICENSE.txt](THIRD-PARTY-LICENSE.txt).
