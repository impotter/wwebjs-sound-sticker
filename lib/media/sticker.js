'use strict';

/**
 * Video -> animated WebP sticker (512x512, under 500 KB).
 *
 * The video is first made square (1:1). By default (`fit: 'crop'`) the centre
 * of the picture is cropped to a square and scaled to fill the whole 512x512
 * canvas, so the sticker shows up square in the chat. With `fit: 'pad'` the
 * whole picture is kept and centred on a transparent 512x512 canvas instead.
 *
 * Every frame is encoded as a complete picture with FFmpeg's `libwebp` encoder.
 * The animated encoder (`libwebp_anim`) is deliberately not used: to save space
 * it keeps blocks from the previous frame whenever they changed by less than a
 * tolerance that grows as quality drops (about 15 levels per channel at quality
 * 30, 20 at quality 12), which leaves stale blocks all over moving images.
 *
 * The output size is then dominated by one trade-off: frames per second versus
 * per-frame quality. Because frames are independent, the size grows linearly
 * with the frame count and the cost of one frame does not depend on the frame
 * rate, so the final size is predictable from a tiny sample:
 *
 *   1. Cut a short sample (three 1-second windows spread across the clip).
 *   2. Encode the sample once per quality level, in parallel, and measure the
 *      average bytes per frame for each quality.
 *   3. Pick the highest frame rate that still leaves a decent quality inside the
 *      size budget; when no frame rate allows that, keep the lowest frame rate
 *      and the best quality that fits (see {@link planEncoding}). Frame rates
 *      are even divisions of the source rate (see {@link fpsLadder}) so motion
 *      stays regular, up to 30 fps, and are capped by `maxFrames` so long
 *      stickers do not stutter on phones.
 *   4. Encode the full clip once; if it is still too heavy, step down quality
 *      or frame rate and try again. If it came out with room to spare, try one
 *      quality step higher and keep it when it still fits.
 *
 *
 * Short clips (at most 90 frames at the top frame rate) are first tried with a
 * single quality-50 encode, which is usually under the limit.
 */

const fs = require('node:fs');
const os = require('node:os');
const { runFfmpeg } = require('./ffmpeg');
const { parseWebp } = require('./webp');

const STICKER_SIZE = 512;
/** Clips whose frame count at the top frame rate stays under this are tried with one direct encode first. */
const DIRECT_MAX_FRAMES = 90;
const DIRECT_QUALITY = 50;

/** Highest frame rate a sticker gets (WhatsApp plays stickers at up to ~30 fps). */
const MAX_FPS = 30;
/** Frame rates below this are not offered (unless the source itself is slower). */
const MIN_FPS = 5;
/** Assumed when the source frame rate cannot be read. */
const DEFAULT_SOURCE_FPS = 30;

/**
 * Frame rates considered for a clip, best first: the source rate divided by
 * 1, 2, 3, ... so every kept frame is an original frame at an even interval
 * (30 fps -> 30, 15, 10, 7.5, 6, 5; 25 fps -> 25, 12.5, 8.33, 6.25, 5).
 * Rates that do not divide the source evenly (e.g. 12 out of 30) drop frames
 * irregularly, which is what makes motion look jerky. Pure function.
 *
 * @param {number | null | undefined} sourceFps
 * @param {number} [maxFps]
 * @returns {number[]}
 */
function fpsLadder(sourceFps, maxFps = MAX_FPS) {
    const source = Number.isFinite(sourceFps) && sourceFps > 0 && sourceFps <= 240 ? sourceFps : DEFAULT_SOURCE_FPS;
    const round = (v) => Math.round(v * 1000) / 1000;
    const ladder = [];
    for (let n = 1; source / n >= MIN_FPS * 0.99; n++) {
        if (source / n <= maxFps + 1e-9) ladder.push(round(source / n));
    }
    return ladder.length ? ladder : [round(Math.min(source, maxFps))];
}
/** libwebp quality levels (0-100) sampled for long clips, best first. */
const QUALITY_LADDER = Object.freeze([75, 60, 45, 30, 20, 12, 6, 2]);
/**
 * Minimum quality worth trading frames for, relaxed in order, per preference:
 * - `smooth` (default): keep as many frames as possible down to quality 12.
 * - `sharp`: the highest fps that fits with quality >= 30, then >= 12.
 */
const QUALITY_FLOORS_BY_PREFERENCE = Object.freeze({ smooth: Object.freeze([12]), sharp: Object.freeze([30, 12]) });

/**
 * libwebp effort (0-6). Level 4 produces files within ~2 % of level 6 at the
 * same quality while being many times faster, so it is used for every encode.
 */
const COMPRESSION_LEVEL = 4;

/** Fraction of the 500 KB limit targeted by the prediction (leaves room for estimation error). */
const BUDGET_RATIO = 0.95;
const MAX_FULL_ENCODES = 4;
/** An upgrade is attempted when its predicted size is within this fraction of the limit (the result is verified anyway). */
const UPGRADE_MARGIN = 1.03;
const SAMPLE = Object.freeze({ windows: 3, windowSeconds: 1, fps: 10 });

/** How a non-square video is made square. */
const FIT_MODES = Object.freeze(['crop', 'pad']);
const DEFAULT_FIT = 'crop';

/**
 * @param {string | undefined} fit
 * @returns {'crop' | 'pad'}
 */
function resolveFit(fit) {
    if (fit === undefined || fit === null) return DEFAULT_FIT;
    if (!FIT_MODES.includes(fit)) throw new Error(`unknown fit "${fit}" (expected ${FIT_MODES.join(' or ')})`);
    return /** @type {'crop' | 'pad'} */ (fit);
}

/**
 * FFmpeg filters that turn any picture into a 1:1 square of `size` pixels.
 * Non-square pixels (sample aspect ratio) are normalised first so the crop is
 * square on screen, not just in stored pixels.
 *
 * - `crop`: centre-crop to the shorter side, then scale to fill the square.
 * - `pad`:  fit inside the square keeping everything, transparent borders.
 *
 * @param {'crop' | 'pad'} [fit]
 * @param {number} [size]
 * @returns {string}
 */
function squareFilter(fit = DEFAULT_FIT, size = STICKER_SIZE) {
    const normalise = 'scale=trunc(iw*sar/2)*2:ih,setsar=1';
    if (resolveFit(fit) === 'pad') {
        return `${normalise},scale=${size}:${size}:force_original_aspect_ratio=decrease,` +
            `format=rgba,pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`;
    }
    return `${normalise},crop='min(iw,ih)':'min(iw,ih)':(iw-ow)/2:(ih-oh)/2,` +
        `scale=${size}:${size}:flags=lanczos,setsar=1,format=rgba`;
}

/** Frame rate as FFmpeg reads it (decimal with up to 3 digits). */
function formatFps(fps) {
    return String(Math.round(fps * 1000) / 1000);
}

/**
 * FFmpeg filter chain: resample to `fps` and make the picture a 512x512 square
 * (see {@link squareFilter}).
 *
 * @param {number} fps
 * @param {'crop' | 'pad'} [fit]
 * @returns {string}
 */
function stickerFilter(fps, fit = DEFAULT_FIT) {
    return `fps=${formatFps(fps)},${squareFilter(fit)}`;
}

/**
 * Encodes `input` (first `duration` seconds) as an animated, looping WebP.
 *
 * @param {string} input
 * @param {string} output
 * @param {{ fps: number, quality: number, duration?: number, fit?: 'crop' | 'pad' }} params
 * @returns {Promise<number>} Output size in bytes.
 */
async function encodeWebp(input, output, { fps, quality, duration, fit }) {
    await runFfmpeg([
        ...(duration ? ['-t', duration.toFixed(3)] : []), '-i', input,
        '-an', '-c:v', 'libwebp', '-lossless', '0', '-q:v', String(quality),
        '-compression_level', String(COMPRESSION_LEVEL),
        '-vf', stickerFilter(fps, fit), '-loop', '0', output
    ]);
    return fs.statSync(output).size;
}

/**
 * Evenly spread, non-trivial sample windows. Clips shorter than the total
 * sample length are sampled whole.
 *
 * @param {number} duration Clip length in seconds.
 * @param {number} [count]
 * @param {number} [windowSeconds]
 * @returns {{ start: number, end: number }[]}
 */
function sampleWindows(duration, count = SAMPLE.windows, windowSeconds = SAMPLE.windowSeconds) {
    if (duration <= count * windowSeconds) return [{ start: 0, end: duration }];
    return Array.from({ length: count }, (_, i) => {
        const start = ((duration - windowSeconds) * (i + 0.5)) / count;
        return { start, end: start + windowSeconds };
    });
}

/**
 * Runs `fn` over `items` with at most `limit` promises in flight.
 *
 * @template T, R
 * @param {readonly T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<R>} fn
 * @returns {Promise<R[]>} Results in input order.
 */
async function mapWithConcurrency(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const index = next++;
            results[index] = await fn(items[index]);
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
    return results;
}

/**
 * Measures the average WebP cost of one frame at every quality of
 * {@link QUALITY_LADDER}, using a short lossless sample of the clip.
 *
 * @param {string} input
 * @param {string} output Final sticker path (temporary files are created next to it).
 * @param {number} duration
 * @param {'crop' | 'pad'} [fit]
 * @returns {Promise<Record<number, number>>} quality -> bytes per frame
 */
async function measureBytesPerFrame(input, output, duration, fit = DEFAULT_FIT) {
    const sample = `${output}.sample.mkv`;
    const windows = sampleWindows(duration)
        .map(({ start, end }) => `between(t,${start.toFixed(3)},${end.toFixed(3)})`).join('+');
    try {
        await runFfmpeg([
            '-t', duration.toFixed(3), '-i', input, '-an',
            '-vf', `fps=${SAMPLE.fps},select='${windows}',setpts=N/(${SAMPLE.fps}*TB),` +
                squareFilter(fit),
            '-c:v', 'ffv1', sample
        ]);

        const limit = Math.max(1, os.availableParallelism ? os.availableParallelism() : os.cpus().length);
        const measurements = await mapWithConcurrency(QUALITY_LADDER, limit, async (quality) => {
            const file = `${output}.q${quality}.webp`;
            try {
                const bytes = await encodeWebp(sample, file, { fps: SAMPLE.fps, quality, fit });
                const info = parseWebp(fs.readFileSync(file));
                return [quality, bytes / Math.max(1, info ? info.frames : 1)];
            } finally {
                fs.rmSync(file, { force: true });
            }
        });
        return Object.fromEntries(measurements);
    } finally {
        fs.rmSync(sample, { force: true });
    }
}

/**
 * @typedef {object} EncodingPlan
 * @property {number} fps
 * @property {number} quality
 * @property {number} predictedBytes
 * @property {boolean} fitsBudget Whether the prediction is under the budget.
 */

/**
 * Chooses frame rate and quality for a clip from measured per-frame costs.
 *
 * Frame rates allowed by `maxFrames` are tried from highest to lowest, for each
 * quality floor in turn (`smooth`: >= 12; `sharp`: >= 30, then >= 12; see
 * {@link QUALITY_FLOORS_BY_PREFERENCE}). The first combination whose predicted
 * size fits the budget wins; within a frame rate the highest fitting quality is
 * used. If even the last floor does not fit, the lowest allowed
 * frame rate is used with the best quality that fits, because sharper frames
 * look better than a few extra blurry ones. Pure function.
 *
 * @param {object} input
 * @param {number} input.duration Clip length in seconds.
 * @param {Record<number, number>} input.bytesPerFrame quality -> average bytes per frame.
 * @param {number} input.budgetBytes Target size.
 * @param {number} input.maxFrames Upper bound for `fps * duration`.
 * @param {readonly number[]} [input.ladder] Frame rates to consider, best first (see {@link fpsLadder}).
 * @param {readonly number[]} [input.floors] Quality floors, relaxed in order.
 * @returns {EncodingPlan}
 */
function planEncoding({
    duration, bytesPerFrame, budgetBytes, maxFrames,
    ladder = fpsLadder(DEFAULT_SOURCE_FPS), floors = QUALITY_FLOORS_BY_PREFERENCE.smooth
}) {
    const allowedFps = ladder.filter((fps) => fps * duration <= maxFrames);
    const fpsOptions = allowedFps.length ? allowedFps : [ladder[ladder.length - 1]];
    const qualities = QUALITY_LADDER.filter((q) => Number.isFinite(bytesPerFrame[q]));
    const predict = (fps, quality) => Math.round(bytesPerFrame[quality] * fps * duration);

    for (const floor of floors) {
        for (const fps of fpsOptions) {
            for (const quality of qualities) {
                if (quality < floor) break;
                const predictedBytes = predict(fps, quality);
                if (predictedBytes <= budgetBytes) return { fps, quality, predictedBytes, fitsBudget: true };
            }
        }
    }

    const fps = fpsOptions[fpsOptions.length - 1];
    for (const quality of qualities) {
        const predictedBytes = predict(fps, quality);
        if (predictedBytes <= budgetBytes) return { fps, quality, predictedBytes, fitsBudget: true };
    }
    const quality = qualities[qualities.length - 1] ?? QUALITY_LADDER[QUALITY_LADDER.length - 1];
    return { fps, quality, predictedBytes: predict(fps, quality), fitsBudget: false };
}

/**
 * Next, lighter setting to try after an encode came out too big: lower the
 * quality while it is still above 12, then lower the frame rate, then squeeze
 * the quality to the bottom. Returns `null` when nothing lighter is left.
 *
 * @param {{ fps: number, quality: number }} current
 * @param {readonly number[]} [ladder] Frame rates, best first.
 * @returns {{ fps: number, quality: number } | null}
 */
function lighterSetting({ fps, quality }, ladder = fpsLadder(DEFAULT_SOURCE_FPS)) {
    const lowerQuality = QUALITY_LADDER.find((q) => q < quality);
    const lowerFps = ladder.find((f) => f < fps);
    if (lowerQuality !== undefined && quality > 12) return { fps, quality: lowerQuality };
    if (lowerFps !== undefined) return { fps: lowerFps, quality };
    if (lowerQuality !== undefined) return { fps, quality: lowerQuality };
    return null;
}

/**
 * Quality one step above `quality` whose predicted size, scaled from the size
 * actually obtained, still fits under `maxBytes`. Pure function.
 *
 * @param {{ quality: number, bytes: number }} current Result of an encode that fit.
 * @param {Record<number, number>} bytesPerFrame quality -> average bytes per frame.
 * @param {number} maxBytes
 * @returns {number | null}
 */
function higherQualityThatFits({ quality, bytes }, bytesPerFrame, maxBytes) {
    const higher = [...QUALITY_LADDER].reverse().find((q) => q > quality);
    if (higher === undefined || !bytesPerFrame[higher] || !bytesPerFrame[quality]) return null;
    const predicted = (bytes * bytesPerFrame[higher]) / bytesPerFrame[quality];
    return predicted <= maxBytes * UPGRADE_MARGIN ? higher : null;
}

/**
 * The plan aims below the limit to absorb estimation errors. When the result
 * left enough room, one more encode at the next quality step is attempted and
 * kept only if it still fits.
 *
 * @returns {Promise<{ encoded: boolean, result: { fps: number, quality: number, bytes: number } | null }>}
 */
async function tryHigherQuality(input, output, duration, current, bytesPerFrame, maxBytes, fit = DEFAULT_FIT) {
    const quality = higherQualityThatFits(current, bytesPerFrame, maxBytes);
    if (quality === null) return { encoded: false, result: null };

    const candidate = `${output}.upgrade.webp`;
    try {
        const bytes = await encodeWebp(input, candidate, { fps: current.fps, quality, duration, fit });
        if (bytes > maxBytes) return { encoded: true, result: null };
        fs.renameSync(candidate, output);
        return { encoded: true, result: { fps: current.fps, quality, bytes } };
    } finally {
        fs.rmSync(candidate, { force: true });
    }
}

/**
 * @typedef {object} StickerResult
 * @property {number} fps
 * @property {number} quality
 * @property {number} bytes
 * @property {number} encodes Number of full-length encodes performed.
 * @property {'direct' | 'planned'} strategy
 * @property {boolean} oversized True if even the lightest attempt exceeds `maxBytes`.
 */

/**
 * Converts the first `duration` seconds of `input` into a WhatsApp animated sticker.
 *
 * @param {string} input Source video.
 * @param {string} output Destination `.webp`.
 * @param {number} duration Seconds to keep.
 * @param {{ maxBytes: number, maxFrames: number, fit?: 'crop' | 'pad', sourceFps?: number | null,
 *   maxFps?: number, prefer?: 'smooth' | 'sharp' }} limits
 *   `fit` decides how the video is made 1:1 (default `'crop'`, see {@link squareFilter}).
 *   `sourceFps` is the frame rate of the input; sticker frame rates are even divisions of it (see {@link fpsLadder}).
 *   `maxFps` caps the sticker frame rate (default 30).
 *   `prefer` trades sharpness for frames (`'smooth'`, default) or frames for sharpness (`'sharp'`).
 * @returns {Promise<StickerResult>}
 */
async function convertToSticker(input, output, duration,
    { maxBytes, maxFrames, fit: fitOption, sourceFps = null, maxFps = MAX_FPS, prefer = 'smooth' }) {
    const fit = resolveFit(fitOption);
    const floors = QUALITY_FLOORS_BY_PREFERENCE[prefer];
    if (!floors) throw new Error(`unknown prefer "${prefer}" (expected smooth or sharp)`);
    const ladder = fpsLadder(sourceFps, maxFps);
    let encodes = 0;

    const directFps = ladder.find((fps) => fps * duration <= Math.min(maxFrames, DIRECT_MAX_FRAMES));
    if (directFps !== undefined) {
        encodes++;
        const direct = { fps: directFps, quality: DIRECT_QUALITY };
        const bytes = await encodeWebp(input, output, { ...direct, duration, fit });
        if (bytes <= maxBytes) return { ...direct, bytes, encodes, strategy: 'direct', oversized: false };
    }

    const bytesPerFrame = await measureBytesPerFrame(input, output, duration, fit);
    /** @type {{ fps: number, quality: number } | null} */
    let setting = planEncoding({ duration, bytesPerFrame, budgetBytes: maxBytes * BUDGET_RATIO, maxFrames, ladder, floors });
    let last = { fps: setting.fps, quality: setting.quality, bytes: Infinity };

    while (setting && encodes < MAX_FULL_ENCODES + 1) {
        encodes++;
        const bytes = await encodeWebp(input, output, { ...setting, duration, fit });
        last = { fps: setting.fps, quality: setting.quality, bytes };
        if (bytes <= maxBytes) {
            const upgraded = await tryHigherQuality(input, output, duration, last, bytesPerFrame, maxBytes, fit);
            if (upgraded.encoded) encodes++;
            return { ...(upgraded.result || last), encodes, strategy: 'planned', oversized: false };
        }
        setting = lighterSetting(setting, ladder);
    }
    return { ...last, encodes, strategy: 'planned', oversized: true };
}

module.exports = {
    STICKER_SIZE, FIT_MODES, QUALITY_LADDER, QUALITY_FLOORS_BY_PREFERENCE,
    fpsLadder, squareFilter, stickerFilter, encodeWebp, measureBytesPerFrame,
    planEncoding, lighterSetting, higherQualityThatFits, convertToSticker
};
