'use strict';

/**
 * Sound stickers for whatsapp-web.js (EXPERIMENTAL).
 *
 *   const { buildSoundSticker, sendSoundSticker, probe } = require('./sound-sticker');
 *
 *   const made = await buildSoundSticker('video.mp4', workDir);   // FFmpeg: .webp + .ogg
 *   await sendSoundSticker(client, chatId, made);                 // upload + send
 *
 * WhatsApp Web internals are not public. If sending fails or the sticker arrives
 * muted, run `node probe.js` and look at the report (see README.md).
 */

const fs = require('node:fs');
const path = require('node:path');
const { MessageMedia } = require('whatsapp-web.js');

const page = require('./lib/page');
const { log } = require('./lib/logger');
const { probeVideo, inspectAudio } = require('./lib/media/probe');
const { convertToSticker } = require('./lib/media/sticker');
const { extractAudio, computeWaveform } = require('./lib/media/audio');
const { parseWebp } = require('./lib/media/webp');
const { validateOutputs } = require('./lib/media/validate');

const AUDIO_MIMETYPE = 'audio/ogg; codecs=opus';

const DEFAULTS = Object.freeze({
    maxSeconds: 25,
    maxFrames: 250,
    maxStickerBytes: 500 * 1024,
    audioKbps: 32,
    audioLeadMs: 100,
    /** How the video is made 1:1: 'crop' (centre crop, fills the square) or 'pad' (transparent borders). */
    fit: 'crop',
    /** Highest sticker frame rate. Frame rates are even divisions of the video's own frame rate. */
    maxFps: 30,
    /** 'smooth': more frames, softer picture. 'sharp': sharper picture, fewer frames. */
    prefer: 'smooth'
});

/** Sticker length: the whole video, capped at `maxSeconds`. */
function clipDuration(probed, maxSeconds) {
    return Math.min(probed || maxSeconds, maxSeconds);
}

/**
 * Turns a video into a square (1:1, 512x512) WebP sticker and an Ogg/Opus track of exactly the same length.
 *
 * @param {string} videoPath Input video (must have an audio track).
 * @param {string} workDir Existing folder where `sticker.webp` and `audio.ogg` are written.
 * @param {Partial<typeof DEFAULTS>} [options]
 * @returns {Promise<{ webpPath: string, oggPath: string, seconds: number, durationExact: number, waveform: number[] }>}
 */
async function buildSoundSticker(videoPath, workDir, options = {}) {
    const cfg = { ...DEFAULTS, ...options };
    const webpPath = path.join(workDir, 'sticker.webp');
    const oggPath = path.join(workDir, 'audio.ogg');

    const info = await probeVideo(videoPath);
    if (!info.hasAudio) throw new Error('NO_AUDIO: the video has no audio track');

    const duration = clipDuration(info.duration, cfg.maxSeconds);
    await Promise.all([
        convertToSticker(videoPath, webpPath, duration, {
            maxBytes: cfg.maxStickerBytes, maxFrames: cfg.maxFrames, fit: cfg.fit,
            sourceFps: info.fps, maxFps: cfg.maxFps, prefer: cfg.prefer
        }),
        extractAudio(videoPath, oggPath, duration, { kbps: cfg.audioKbps, leadMs: cfg.audioLeadMs })
    ]);

    // The animation length is a sum of whole-millisecond frames; make the audio match
    // exactly, otherwise the sound drifts every time the sticker loops.
    const animation = parseWebp(fs.readFileSync(webpPath));
    let finalDuration = duration;
    if (animation && animation.duration > 0) {
        finalDuration = animation.duration;
        const audio = await inspectAudio(oggPath).catch(() => null);
        if (!audio || !audio.duration || Math.abs(audio.duration - animation.duration) > 0.01) {
            await extractAudio(videoPath, oggPath, animation.duration, { kbps: cfg.audioKbps, leadMs: cfg.audioLeadMs });
        }
    }

    const warnings = await validateOutputs(webpPath, oggPath, finalDuration, cfg.maxStickerBytes);
    if (warnings && warnings.length) log('WARN', warnings.join(' | '));

    const waveform = Array.from(await computeWaveform(oggPath));
    return { webpPath, oggPath, seconds: Math.max(1, Math.round(finalDuration)), durationExact: finalDuration, waveform };
}

/** Makes sure the helper object exists in the WhatsApp Web page. */
async function ensureInstalled(client) {
    if (!client.pupPage) throw new Error('client is not ready (no pupPage). Wait for the "ready" event.');
    await client.pupPage.evaluate(page.install);
}

/**
 * Dumps what this WhatsApp Web build exposes around protobuf encoding.
 * Run it once with a linked session; send the JSON to whoever is helping you debug.
 *
 * @param {import('whatsapp-web.js').Client} client Ready client.
 */
async function probe(client) {
    await ensureInstalled(client);
    return client.pupPage.evaluate(page.probe);
}

// Only one sound sticker at a time: the hook is armed globally while one is being sent.
let queue = Promise.resolve();

/**
 * Uploads the audio, sends the sticker and reports what happened.
 *
 * @param {import('whatsapp-web.js').Client} client Ready client.
 * @param {string} chatId
 * @param {{ webpPath: string, oggPath: string, seconds: number, waveform: number[] }} made Result of {@link buildSoundSticker}.
 * @param {{ quotedMessageId?: string }} [options]
 * @returns {Promise<{ message: any, audioEmbedded: boolean, details: object }>}
 */
function sendSoundSticker(client, chatId, made, options = {}) {
    const run = queue.then(() => sendNow(client, chatId, made, options));
    queue = run.catch(() => {});
    return run;
}

async function sendNow(client, chatId, made, options) {
    await ensureInstalled(client);

    const oggB64 = fs.readFileSync(made.oggPath).toString('base64');
    const details = await client.pupPage.evaluate(page.prepare, {
        oggB64, mimetype: AUDIO_MIMETYPE, seconds: made.seconds, waveform: made.waveform
    });
    log('SOUND', `audio uploaded | spec ${details.specPatched ? 'patched' : 'already had the field'} ` +
        `(${details.fieldName}) | hooks=${details.hooks} | key from ${details.keySource}`);

    const sticker = new MessageMedia('image/webp', fs.readFileSync(made.webpPath).toString('base64'), 'sticker.webp');
    let message;
    let injected = 0;
    try {
        message = await client.sendMessage(chatId, sticker, {
            sendMediaAsSticker: true,
            ...(options.quotedMessageId ? { quotedMessageId: options.quotedMessageId } : {})
        });
    } finally {
        ({ injected } = await client.pupPage.evaluate(page.finish));
    }

    const audioEmbedded = injected > 0;
    log('SOUND', audioEmbedded
        ? 'audio was added to the outgoing sticker'
        : 'WARNING: the hook never saw the outgoing sticker, it was sent WITHOUT sound. Run probe.js.');
    return { message, audioEmbedded, details };
}

module.exports = { buildSoundSticker, sendSoundSticker, probe, DEFAULTS };
