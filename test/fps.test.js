'use strict';

// Frame-rate choice: even divisions of the source rate, capped, and the smooth/sharp preference.

const test = require('node:test');
const assert = require('node:assert/strict');
const { fpsLadder, planEncoding, lighterSetting, QUALITY_FLOORS_BY_PREFERENCE } = require('../lib/media/sticker');
const { parseFrameRate } = require('../lib/media/probe');

test('fpsLadder uses even divisions of the source frame rate, capped at 30', () => {
    assert.deepEqual(fpsLadder(30), [30, 15, 10, 7.5, 6, 5]);
    assert.deepEqual(fpsLadder(25), [25, 12.5, 8.333, 6.25, 5]);
    assert.deepEqual(fpsLadder(60).slice(0, 4), [30, 20, 15, 12]);
    assert.deepEqual(fpsLadder(29.97).slice(0, 2), [29.97, 14.985]);
    assert.deepEqual(fpsLadder(30, 15), [15, 10, 7.5, 6, 5]);
});

test('fpsLadder never goes above a slow source and falls back to 30 when unknown', () => {
    assert.deepEqual(fpsLadder(3), [3]);
    assert.deepEqual(fpsLadder(10), [10, 5]);
    assert.deepEqual(fpsLadder(null), fpsLadder(30));
    assert.deepEqual(fpsLadder(0), fpsLadder(30));
});

test('parseFrameRate reads FFprobe rationals', () => {
    assert.equal(parseFrameRate('30/1'), 30);
    assert.ok(Math.abs(parseFrameRate('30000/1001') - 29.97) < 0.01);
    assert.equal(parseFrameRate('0/0'), null);
    assert.equal(parseFrameRate(undefined), null);
});

test('smooth keeps more frames than sharp for the same budget', () => {
    const bytesPerFrame = { 75: 12000, 60: 10000, 45: 8000, 30: 6500, 20: 5000, 12: 4000, 6: 3200, 2: 2800 };
    const common = { duration: 8, bytesPerFrame, budgetBytes: 486000, maxFrames: 250, ladder: fpsLadder(30) };
    const smooth = planEncoding({ ...common, floors: QUALITY_FLOORS_BY_PREFERENCE.smooth });
    const sharp = planEncoding({ ...common, floors: QUALITY_FLOORS_BY_PREFERENCE.sharp });
    assert.equal(smooth.fps, 15);
    assert.equal(sharp.fps, 7.5);
    assert.ok(sharp.quality > smooth.quality);
});

test('lighterSetting steps down along the given ladder', () => {
    assert.deepEqual(lighterSetting({ fps: 15, quality: 12 }, fpsLadder(30)), { fps: 10, quality: 12 });
    assert.deepEqual(lighterSetting({ fps: 12.5, quality: 12 }, fpsLadder(25)), { fps: 8.333, quality: 12 });
});
