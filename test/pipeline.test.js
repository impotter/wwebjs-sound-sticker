'use strict';

// Real FFmpeg pipeline: video with sound -> animated WebP + Ogg/Opus of equal length.
// Skipped automatically when FFmpeg (with libwebp and libopus) is not installed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { buildSoundSticker } = require('../sound-sticker');
const { parseWebp } = require('../lib/media/webp');
const { inspectAudio } = require('../lib/media/probe');

function ffmpegHas(...encoders) {
    try {
        const out = execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' });
        return encoders.every((e) => out.includes(` ${e} `));
    } catch (e) { return false; }
}

const ready = ffmpegHas('libwebp', 'libopus');

test('a video with sound becomes a sticker and an audio track of the same length', { skip: !ready && 'FFmpeg lacks libwebp/libopus' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwebjs-ss-test-'));
    try {
        const video = path.join(dir, 'in.mp4');
        execFileSync('ffmpeg', ['-v', 'error', '-y',
            '-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x240:rate=15',
            '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
            '-shortest', '-c:v', 'mpeg4', '-c:a', 'aac', video]);

        const made = await buildSoundSticker(video, dir);

        const webp = parseWebp(fs.readFileSync(made.webpPath));
        const audio = await inspectAudio(made.oggPath);
        assert.equal(webp.animated, true);
        assert.equal(webp.width, 512);
        assert.ok(fs.statSync(made.webpPath).size <= 500 * 1024, 'sticker must fit WhatsApp limit');
        assert.ok(Math.abs(audio.duration - webp.duration) <= 0.05, `audio ${audio.duration} vs animation ${webp.duration}`);
        assert.equal(made.waveform.length, 64);
        assert.ok(made.waveform.every((v) => v >= 0 && v <= 100));
        assert.ok(made.seconds >= 1);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('a video without audio is rejected with NO_AUDIO', { skip: !ready && 'FFmpeg lacks libwebp/libopus' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwebjs-ss-test-'));
    try {
        const video = path.join(dir, 'silent.mp4');
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=160x120:rate=10',
            '-c:v', 'mpeg4', '-an', video]);
        await assert.rejects(() => buildSoundSticker(video, dir), /NO_AUDIO/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
