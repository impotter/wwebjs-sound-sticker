'use strict';

// Tests the logic that runs inside WhatsApp Web against a MOCK of its module
// system. This proves the spec patching, hooking, injection and cleanup logic.
// It does NOT prove that the real WhatsApp Web exposes these modules: that is
// what `node probe.js` and a real send are for.

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const page = require('../lib/page');

/** Builds a fake WhatsApp Web page. `opts` tweaks the shape of the fake internals. */
function makePage(opts = {}) {
    const audioDescriptor = ['AUDIO_TYPE_TOKEN', 'MESSAGE'];
    audioDescriptor.unshift(7); // [7, 'AUDIO_TYPE_TOKEN', 'MESSAGE']

    const stickerFieldsObj = {
        url: [1, 'STRING'],
        fileSha256: [2, 'BYTES'],
        isAnimated: [13, 'BOOL'],
        ...(opts.existingField26 ? { stickerSound: [26, 'MESSAGE'] } : {})
    };
    if (opts.frozen) Object.freeze(stickerFieldsObj);
    const messageFieldsObj = { stickerMessage: [26, 'MESSAGE'], audioMessage: opts.badAudioDescriptor ? 'nope' : audioDescriptor };

    const wrapSpec = (fields) => (opts.internalSpec ? { name: 'x', internalSpec: fields } : fields);

    const calls = [];
    const utils = {
        typeAttributeFromProtobuf(proto) { calls.push(['type', proto]); return 'media'; },
        encodeMaybeMsgProto(proto) { calls.push(['encode', proto]); return new Uint8Array([1]); },
        SomeClass: class Foo {},
        constantValue: 42
    };
    const originals = { type: utils.typeAttributeFromProtobuf, encode: utils.encodeMaybeMsgProto };

    const uploadResult = opts.uploadResult || {
        url: 'https://mmg.whatsapp.net/o1/v/t62/audio.enc',
        directPath: '/o1/v/t62/audio.enc',
        encFilehash: Buffer.alloc(32, 7).toString('base64'),
        mediaKey: Buffer.alloc(32, 9).toString('base64')
    };

    const modules = {
        __debug: { modulesMap: { 'WAWebProtobufsE2E.pb': {}, WAWebE2EProtoUtils: {}, 'WAWebE2EProtoGenerator': {} } },
        'WAWebProtobufsE2E.pb': {
            StickerMessageSpec: wrapSpec(stickerFieldsObj),
            MessageSpec: wrapSpec(messageFieldsObj)
        },
        WAWebE2EProtoUtils: utils,
        WAWebE2EProtoGenerator: { generate(proto) { calls.push(['generate', proto]); return proto; } },
        WAWebUploadManager: { encryptAndUpload: async () => uploadResult },
        WAWebStartMediaUploadQpl: { startMediaUploadQpl: () => ({}) }
    };

    const sandbox = {
        atob, btoa, Blob, File, AbortController, console,
        crypto: globalThis.crypto
    };
    sandbox.window = sandbox;
    sandbox.require = (name) => { if (!(name in modules)) throw new Error('unknown module ' + name); return modules[name]; };
    sandbox.WWebJS = {
        mediaInfoToFile: ({ data, mimetype, filename }) => new File([Buffer.from(data, 'base64')], filename, { type: mimetype }),
        getFileHash: async (file) => Buffer.from(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())).toString('base64'),
        generateHash: async (n) => 'k'.repeat(n)
    };
    vm.createContext(sandbox);

    const run = (fn, arg) => vm.runInContext(`(${fn.toString()})`, sandbox)(arg);
    return { sandbox, modules, utils, originals, calls, stickerFieldsObj, run };
}

const PREPARE_ARGS = { oggB64: Buffer.from('OggS-fake-audio').toString('base64'), mimetype: 'audio/ogg; codecs=opus', seconds: 3, waveform: [1, 50, 100] };

test('install is idempotent', () => {
    const p = makePage();
    assert.equal(p.run(page.install).already, false);
    assert.equal(p.run(page.install).already, true);
});

test('prepare patches field 26 onto StickerMessage using the audioMessage descriptor', async () => {
    const p = makePage();
    p.run(page.install);
    const result = await p.run(page.prepare, PREPARE_ARGS);

    assert.equal(result.specPatched, true);
    assert.equal(result.fieldName, 'soundStickerAudio');
    assert.deepEqual([...p.stickerFieldsObj.soundStickerAudio], [26, 'AUDIO_TYPE_TOKEN', 'MESSAGE']);
    assert.ok(result.hooks >= 3, 'hooks both E2E modules');
    assert.match(result.keySource, /upload result/);
});

test('the audio is injected into an outgoing sticker only, with correct field values', async () => {
    const p = makePage();
    p.run(page.install);
    await p.run(page.prepare, PREPARE_ARGS);

    const text = { conversation: 'hi' };
    p.utils.encodeMaybeMsgProto(text);
    assert.equal(text.soundStickerAudio, undefined);
    assert.equal(Object.keys(text).length, 1, 'non-sticker messages are untouched');

    const outgoing = { stickerMessage: { fileSha256: new Uint8Array(32), isAnimated: true } };
    p.utils.typeAttributeFromProtobuf(outgoing);
    const audio = outgoing.stickerMessage.soundStickerAudio;
    assert.ok(audio, 'audio object added');
    assert.equal(audio.url, 'https://mmg.whatsapp.net/o1/v/t62/audio.enc');
    assert.equal(audio.directPath, '/o1/v/t62/audio.enc');
    assert.equal(audio.mimetype, 'audio/ogg; codecs=opus');
    assert.equal(audio.ptt, true);
    assert.equal(audio.seconds, 3);
    assert.equal(audio.fileLength, Buffer.from('OggS-fake-audio').length);
    assert.equal(audio.mediaKey.length, 32);
    assert.equal(audio.fileSha256.length, 32);
    assert.equal(audio.fileEncSha256.length, 32);
    assert.deepEqual([...audio.waveform], [1, 50, 100]);
    assert.ok(audio.mediaKeyTimestamp > 1_700_000_000);

    // A second hook seeing the same proto must not inject twice.
    p.utils.encodeMaybeMsgProto(outgoing);
    assert.equal(p.run(page.finish).injected, 1);
});

test('finish restores every hooked function and clears the pending audio', async () => {
    const p = makePage();
    p.run(page.install);
    await p.run(page.prepare, PREPARE_ARGS);
    assert.notEqual(p.utils.typeAttributeFromProtobuf, p.originals.type);

    const { injected } = p.run(page.finish);
    assert.equal(injected, 0, 'nothing was sent in this test');
    assert.equal(p.utils.typeAttributeFromProtobuf, p.originals.type);
    assert.equal(p.utils.encodeMaybeMsgProto, p.originals.encode);

    const later = { stickerMessage: { fileSha256: new Uint8Array(32) } };
    p.utils.encodeMaybeMsgProto(later);
    assert.equal(later.stickerMessage.soundStickerAudio, undefined, 'later stickers stay silent');
});

test('classes and non-function exports are left alone', async () => {
    const p = makePage();
    p.run(page.install);
    const before = p.utils.SomeClass;
    await p.run(page.prepare, PREPARE_ARGS);
    assert.equal(p.utils.SomeClass, before);
    assert.equal(p.utils.constantValue, 42);
    p.run(page.finish);
});

test('works when the spec hides its fields in internalSpec', async () => {
    const p = makePage({ internalSpec: true });
    p.run(page.install);
    const result = await p.run(page.prepare, PREPARE_ARGS);
    assert.equal(result.specPatched, true);
    assert.ok(p.stickerFieldsObj.soundStickerAudio);
    p.run(page.finish);
});

test('reuses a field 26 that WhatsApp already knows, without patching', async () => {
    const p = makePage({ existingField26: true });
    p.run(page.install);
    const result = await p.run(page.prepare, PREPARE_ARGS);
    assert.equal(result.specPatched, false);
    assert.equal(result.fieldName, 'stickerSound');
    assert.equal(p.stickerFieldsObj.soundStickerAudio, undefined);
    const outgoing = { stickerMessage: {} };
    p.utils.encodeMaybeMsgProto(outgoing);
    assert.ok(outgoing.stickerMessage.stickerSound);
    p.run(page.finish);
});

test('a frozen spec fails loudly instead of sending a muted sticker silently', async () => {
    const p = makePage({ frozen: true });
    p.run(page.install);
    await assert.rejects(() => p.run(page.prepare, PREPARE_ARGS), /spec patch failed.*(frozen|read-only)/);
    assert.equal(p.utils.encodeMaybeMsgProto, p.originals.encode, 'no hooks left behind');
});

test('an unexpected audioMessage descriptor is reported with its shape', async () => {
    const p = makePage({ badAudioDescriptor: true });
    p.run(page.install);
    await assert.rejects(() => p.run(page.prepare, PREPARE_ARGS), /unexpected shape/);
});

test('an unexpected upload result lists the keys it did return', async () => {
    const p = makePage({ uploadResult: { url: 'https://x', weird: 1 } });
    p.run(page.install);
    await assert.rejects(() => p.run(page.prepare, PREPARE_ARGS), /unexpected upload result, keys: url, weird/);
});

test('a 32-character generated key is accepted as raw bytes when the upload returns none', async () => {
    const p = makePage({ uploadResult: {
        url: 'https://x', directPath: '/d', encFilehash: Buffer.alloc(32, 1).toString('base64')
    } });
    p.run(page.install);
    const result = await p.run(page.prepare, PREPARE_ARGS);
    assert.match(result.keySource, /generated key/);
    p.run(page.finish);
});

test('probe returns a JSON-serialisable report describing the spec', () => {
    const p = makePage({ existingField26: true });
    p.run(page.install);
    const report = p.run(page.probe);
    const roundTrip = JSON.parse(JSON.stringify(report));
    assert.deepEqual(roundTrip.stickerSpec.alreadyHasField26, ['stickerSound']);
    assert.ok(roundTrip.e2eProtoUtilsExports.includes('typeAttributeFromProtobuf:function'));
    assert.equal(roundTrip.requireWorks, true);
});

test('probe says so plainly when the spec cannot be found', () => {
    const p = makePage();
    p.modules['WAWebProtobufsE2E.pb'] = { StickerMessageSpec: { something: 'else' } };
    p.run(page.install);
    const report = p.run(page.probe);
    assert.equal(report.stickerSpec, null);
    assert.ok(report.stickerSpecShape);
});

// ---- Node-side orchestration (sendSoundSticker) against the same mock page ----

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sendSoundSticker } = require('../sound-sticker');

function fakeClient(p, sendMessage) {
    return { pupPage: { evaluate: async (fn, arg) => p.run(fn, arg) }, sendMessage };
}

function fakeFiles() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wwebjs-ss-fake-'));
    fs.writeFileSync(path.join(dir, 's.webp'), Buffer.from('RIFFxxxxWEBP'));
    fs.writeFileSync(path.join(dir, 'a.ogg'), Buffer.from('OggS-fake-audio'));
    return { dir, made: { webpPath: path.join(dir, 's.webp'), oggPath: path.join(dir, 'a.ogg'), seconds: 3, waveform: [10, 20, 30] } };
}

test('sendSoundSticker: audioEmbedded is true when WhatsApp encodes the sticker, and hooks are removed', async () => {
    const p = makePage();
    const { dir, made } = fakeFiles();
    try {
        let sentWith;
        const client = fakeClient(p, async (chatId, media, options) => {
            sentWith = { chatId, mimetype: media.mimetype, options };
            p.utils.encodeMaybeMsgProto({ stickerMessage: { fileSha256: new Uint8Array(32) } }); // WA encodes the outgoing message
            return { id: 'sent' };
        });
        const result = await sendSoundSticker(client, '123@c.us', made, { quotedMessageId: 'ABC' });

        assert.equal(result.audioEmbedded, true);
        assert.equal(result.message.id, 'sent');
        assert.equal(sentWith.mimetype, 'image/webp');
        assert.equal(sentWith.options.sendMediaAsSticker, true);
        assert.equal(sentWith.options.quotedMessageId, 'ABC');
        assert.equal(p.utils.encodeMaybeMsgProto, p.originals.encode, 'hooks restored after sending');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('sendSoundSticker: reports audioEmbedded=false when the hook never sees the sticker', async () => {
    const p = makePage();
    const { dir, made } = fakeFiles();
    try {
        const client = fakeClient(p, async () => ({ id: 'sent' })); // WA never calls the hooked functions
        const result = await sendSoundSticker(client, '123@c.us', made);
        assert.equal(result.audioEmbedded, false);
        assert.equal(p.utils.encodeMaybeMsgProto, p.originals.encode);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('sendSoundSticker: a failing send still removes the hooks and rethrows', async () => {
    const p = makePage();
    const { dir, made } = fakeFiles();
    try {
        const client = fakeClient(p, async () => { throw new Error('network down'); });
        await assert.rejects(() => sendSoundSticker(client, '123@c.us', made), /network down/);
        assert.equal(p.utils.encodeMaybeMsgProto, p.originals.encode, 'no hooks left behind');
        // and the queue is not poisoned: the next send works
        const ok = fakeClient(p, async () => { p.utils.encodeMaybeMsgProto({ stickerMessage: {} }); return {}; });
        assert.equal((await sendSoundSticker(ok, '123@c.us', made)).audioEmbedded, true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('sendSoundSticker: two sends at once are serialised (one hook window at a time)', async () => {
    const p = makePage();
    const { dir, made } = fakeFiles();
    try {
        let active = 0, maxActive = 0;
        const client = fakeClient(p, async () => {
            active++; maxActive = Math.max(maxActive, active);
            await new Promise((r) => setTimeout(r, 20));
            p.utils.encodeMaybeMsgProto({ stickerMessage: {} });
            active--; return {};
        });
        const [a, b] = await Promise.all([sendSoundSticker(client, 'a@c.us', made), sendSoundSticker(client, 'b@c.us', made)]);
        assert.equal(maxActive, 1);
        assert.equal(a.audioEmbedded && b.audioEmbedded, true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
