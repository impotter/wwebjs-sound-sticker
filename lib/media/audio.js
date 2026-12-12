'use strict';

/**
 * Audio track of a sound sticker: Opus in an Ogg container, mono, exactly as
 * long as the sticker animation, plus the 64-bar waveform WhatsApp displays.
 */

const fs = require('node:fs');
const { runFfmpeg, runFfmpegToBuffer } = require('./ffmpeg');

/**
 * Extracts `duration` seconds of audio from `input` into a mono Ogg/Opus file.
 *
 * The clip starts `leadMs` milliseconds into the video: WhatsApp starts the
 * sound slightly after the animation, so skipping a few milliseconds keeps both
 * in sync. The audio is first decoded to 48 kHz PCM, padded with silence and
 * trimmed, so the file has exactly `duration * 48000` samples.
 *
 * @param {string} input Source video.
 * @param {string} output Destination `.ogg`.
 * @param {number} duration Seconds.
 * @param {{ kbps?: number, leadMs?: number }} [options]
 */
async function extractAudio(input, output, duration, { kbps = 32, leadMs = 0 } = {}) {
    const seconds = duration.toFixed(3);
    const wav = `${output}.wav`;
    await runFfmpeg([
        ...(leadMs > 0 ? ['-ss', (leadMs / 1000).toFixed(3)] : []),
        '-i', input, '-vn', '-map', '0:a:0',
        '-af', `aresample=48000:first_pts=0,apad=whole_dur=${seconds}`,
        '-ac', '1', '-c:a', 'pcm_s16le', '-t', seconds, wav
    ]);
    try {
        await runFfmpeg(['-i', wav, '-c:a', 'libopus', '-b:a', `${kbps}k`, '-map_metadata', '-1', output]);
    } finally {
        fs.rmSync(wav, { force: true });
    }
}

/**
 * Reduces signed 16-bit little-endian mono PCM to `bars` loudness values
 * scaled to 0-100 (the loudest bar is always 100). Pure function.
 *
 * @param {Buffer} pcm
 * @param {number} [bars]
 * @returns {Uint8Array}
 */
function waveformFromPcm(pcm, bars = 64) {
    const samples = Math.floor(pcm.length / 2);
    const levels = new Array(bars).fill(0);
    if (samples === 0) return Uint8Array.from(levels);

    const perBar = Math.max(1, Math.floor(samples / bars));
    for (let bar = 0; bar < bars; bar++) {
        const from = bar * perBar;
        const to = Math.min(samples, from + perBar);
        let sum = 0;
        for (let i = from; i < to; i++) sum += Math.abs(pcm.readInt16LE(i * 2));
        levels[bar] = to > from ? sum / (to - from) : 0;
    }
    const peak = Math.max(...levels) || 1;
    return Uint8Array.from(levels.map((v) => Math.round((v / peak) * 100)));
}

/**
 * Decodes an audio file to 8 kHz PCM and computes its waveform.
 *
 * @param {string} file
 * @returns {Promise<Uint8Array>} 64 values between 0 and 100.
 */
async function computeWaveform(file) {
    const pcm = await runFfmpegToBuffer(['-i', file, '-vn', '-f', 's16le', '-ac', '1', '-ar', '8000', '-']);
    return waveformFromPcm(pcm);
}

module.exports = { extractAudio, waveformFromPcm, computeWaveform };
