'use strict';

/**
 * Code that runs INSIDE the WhatsApp Web page (through `page.evaluate`).
 *
 * Puppeteer serialises each function with `toString()`, so every exported
 * function must be self-contained: it may only use `window`, browser globals
 * and its own arguments. State lives in `window.__soundSticker`.
 *
 * Idea (idea from the Baileys-based whatsapp-sound-sticker-bot): a sticker with sound is a normal
 * `StickerMessage` that carries a full `AudioMessage` in protobuf field 26.
 * WhatsApp Web encodes messages from a declarative spec, so we
 *   1. make sure that spec knows field 26 on StickerMessage (patch it if not),
 *   2. upload the audio like a voice note,
 *   3. while the sticker is being sent, drop the audio object into the
 *      outgoing `stickerMessage`, and
 *   4. restore everything afterwards.
 *
 * WhatsApp Web internals are not public and change often. Every step reports
 * what it found so a failure is explained instead of silent.
 */

/** Creates the helper object once per page load. Safe to call repeatedly. */
function install() {
    if (window.__soundSticker) return { already: true };

    const S = (window.__soundSticker = { pending: null, restore: [], hooked: [] });
    const AUDIO_FIELD = 26;

    S.req = (name) => {
        try { return window.require(name); } catch (e) { return null; }
    };

    S.moduleNames = () => {
        try {
            const dbg = window.require('__debug');
            return Object.keys((dbg && dbg.modulesMap) || {});
        } catch (e) { return []; }
    };

    S.describe = (value, depth = 3) => {
        const seen = new WeakSet();
        const walk = (v, d) => {
            if (typeof v === 'function') return '[function ' + (v.name || 'anonymous') + ']';
            if (v === undefined) return '[undefined]';
            if (v === null || typeof v !== 'object') return v;
            if (v instanceof Uint8Array) return '[bytes ' + v.length + ']';
            if (seen.has(v)) return '[circular]';
            if (d <= 0) return '[object]';
            seen.add(v);
            if (Array.isArray(v)) return v.slice(0, 8).map((x) => walk(x, d - 1));
            const out = {};
            for (const k of Object.keys(v).slice(0, 12)) out[k] = walk(v[k], d - 1);
            return out;
        };
        try { return walk(value, depth); } catch (e) { return '[unprintable: ' + e.message + ']'; }
    };

    S.b64ToBytes = (b64) => {
        const bin = atob(b64);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    };

    S.toBytes = (v) => {
        if (v instanceof Uint8Array) return v;
        if (v instanceof ArrayBuffer) return new Uint8Array(v);
        if (Array.isArray(v)) return Uint8Array.from(v);
        if (typeof v === 'string') return S.b64ToBytes(v);
        return null;
    };

    /** Returns a 32-byte key from the several shapes WhatsApp Web may hand back. */
    S.resolveKey = (candidates) => {
        for (const [label, value] of candidates) {
            if (value == null) continue;
            const bytes = S.toBytesSafe(value);
            if (bytes && bytes.length === 32) return { bytes, label: label + ' (base64/bytes)' };
            if (typeof value === 'string' && value.length === 32) {
                return { bytes: Uint8Array.from(value, (c) => c.charCodeAt(0)), label: label + ' (raw 32-char string)' };
            }
        }
        return null;
    };
    S.toBytesSafe = (v) => { try { return S.toBytes(v); } catch (e) { return null; } };

    /** The object that holds the fields of a generated protobuf spec, wherever it hides. */
    S.fieldsOf = (spec, mustHave) => {
        if (!spec || typeof spec !== 'object') return null;
        const candidates = [spec, spec.internalSpec, spec.spec, spec.fields, spec.$spec];
        return candidates.find((c) => c && typeof c === 'object' && mustHave.every((k) => k in c)) || null;
    };

    S.hasNumber = (descriptor, n) => (Array.isArray(descriptor)
        ? descriptor[0] === n
        : !!descriptor && typeof descriptor === 'object' && descriptor.number === n);

    /** Resolves a sub-spec that may be stored directly or behind a lazy thunk `() => spec`. */
    S.resolveSpec = (v) => {
        try {
            if (typeof v === 'function') {
                const r = v();
                return r && typeof r === 'object' ? r : null;
            }
        } catch (e) { return null; }
        return v && typeof v === 'object' ? v : null;
    };

    /** Finds the sub-spec of a message field (e.g. `stickerMessage`) inside a descriptor array/object. */
    S.subSpecFromDescriptor = (descriptor, mustHave) => {
        const parts = Array.isArray(descriptor) ? descriptor : (descriptor && typeof descriptor === 'object' ? Object.values(descriptor) : []);
        for (const part of parts) {
            const spec = S.resolveSpec(part);
            const fields = spec && S.fieldsOf(spec, mustHave);
            if (fields) return fields;
        }
        return null;
    };

    S.findSpecs = () => {
        const names = S.moduleNames().filter((n) => /^WAWebProtobufsE2E/.test(n));
        if (!names.includes('WAWebProtobufsE2E.pb')) names.unshift('WAWebProtobufsE2E.pb');
        for (const name of names) {
            const mod = S.req(name);
            if (!mod) continue;
            const messageFields = S.fieldsOf(mod.MessageSpec, ['stickerMessage', 'audioMessage']);
            // 1) exported directly, 2) reachable through MessageSpec (lazy thunk in newer builds)
            const stickerFields = S.fieldsOf(mod.StickerMessageSpec, ['fileSha256', 'isAnimated']) ||
                (messageFields && S.subSpecFromDescriptor(messageFields.stickerMessage, ['fileSha256', 'isAnimated']));
            if (!stickerFields) continue;
            return { name, stickerFields, messageFields };
        }
        return null;
    };

    /** Makes StickerMessage know field 26 (the embedded audio). */
    S.patchSpec = () => {
        const found = S.findSpecs();
        if (!found) return { ok: false, reason: 'StickerMessage spec not found (run probe)' };

        for (const [key, descriptor] of Object.entries(found.stickerFields)) {
            if (S.hasNumber(descriptor, AUDIO_FIELD)) {
                return { ok: true, fieldName: key, patched: false, module: found.name };
            }
        }

        const template = found.messageFields && found.messageFields.audioMessage;
        if (!Array.isArray(template)) {
            return { ok: false, reason: 'Message.audioMessage descriptor has an unexpected shape: ' +
                JSON.stringify(S.describe(template)) };
        }

        const fieldName = 'soundStickerAudio';
        try { found.stickerFields[fieldName] = [AUDIO_FIELD, ...template.slice(1)]; } catch (e) {
            return { ok: false, reason: 'StickerMessage spec is read-only: ' + e.message };
        }
        if (!(fieldName in found.stickerFields)) return { ok: false, reason: 'StickerMessage spec is frozen' };
        return { ok: true, fieldName, patched: true, module: found.name };
    };

    /** Adds the pending audio to an outgoing proto object that carries a sticker. */
    S.inject = (proto) => {
        const pending = S.pending;
        if (!pending || !proto || typeof proto !== 'object') return;
        const sticker = proto.stickerMessage || (proto.message && proto.message.stickerMessage);
        if (sticker && typeof sticker === 'object' && sticker[pending.fieldName] === undefined) {
            sticker[pending.fieldName] = pending.audio;
            pending.injected++;
        }
    };

    /** Temporarily wraps every function of the E2E protobuf helper modules. */
    S.hook = () => {
        const targets = new Set(['WAWebE2EProtoUtils']);
        S.moduleNames().filter((n) => /^WAWebE2EProto/.test(n)).forEach((n) => targets.add(n));
        for (const modName of targets) {
            const mod = S.req(modName);
            if (!mod) continue;
            for (const key of Object.keys(mod)) {
                const original = mod[key];
                if (typeof original !== 'function' || original.__soundStickerWrapped) continue;
                if (/^class\s/.test(Function.prototype.toString.call(original))) continue;
                const wrapped = function (...args) {
                    for (const arg of args) S.inject(arg);
                    return original.apply(this, args);
                };
                wrapped.__soundStickerWrapped = true;
                try { mod[key] = wrapped; } catch (e) { continue; }
                if (mod[key] === wrapped) {
                    S.restore.push(() => { try { mod[key] = original; } catch (e) { /* ignore */ } });
                    S.hooked.push(modName + '.' + key);
                }
            }
        }
        return S.hooked.length;
    };

    S.unhook = () => {
        while (S.restore.length) S.restore.pop()();
        S.hooked = [];
    };

    return { already: false };
}

/** Dumps what WhatsApp Web exposes around protobuf encoding. JSON-safe. */
function probe() {
    const S = window.__soundSticker;
    const names = S.moduleNames();
    const report = {
        requireWorks: typeof window.require === 'function',
        debugModules: names.length,
        e2eModules: names.filter((n) => /E2EProto|ProtobufsE2E|ProtoUtils|WAProtoConst|EncodeProto/i.test(n)).slice(0, 80)
    };

    const utils = S.req('WAWebE2EProtoUtils');
    report.e2eProtoUtilsExports = utils ? Object.keys(utils).map((k) => k + ':' + typeof utils[k]) : null;

    const pb = S.req('WAWebProtobufsE2E.pb');
    report.pbExportsSample = pb ? Object.keys(pb).filter((k) => /^(Message|StickerMessage|AudioMessage)Spec$/.test(k)) : null;

    const found = S.findSpecs();
    if (!found) {
        report.stickerSpec = null;
        report.stickerSpecShape = pb && pb.StickerMessageSpec ? S.describe(pb.StickerMessageSpec, 2) : '[no StickerMessageSpec]';
        const mf = pb && S.fieldsOf(pb.MessageSpec, ['stickerMessage']);
        report.messageSpecKeys = pb && pb.MessageSpec ? Object.keys(pb.MessageSpec).slice(0, 12) : null;
        report.messageSpecFieldsFound = !!mf;
        report.stickerDescriptorInMessage = mf ? S.describe(mf.stickerMessage, 3) : null;
        report.stickerDescriptorParts = mf && Array.isArray(mf.stickerMessage)
            ? mf.stickerMessage.map((x) => typeof x + (typeof x === 'function' ? ':' + (x.name || 'anon') : '')) : null;
        report.messageSpecSampleKeys = mf ? Object.keys(mf).slice(0, 15) : null;
    } else {
        const withField26 = Object.entries(found.stickerFields).filter(([, d]) => S.hasNumber(d, 26)).map(([k]) => k);
        report.stickerSpec = {
            module: found.name,
            fieldNames: Object.keys(found.stickerFields),
            alreadyHasField26: withField26,
            frozen: Object.isFrozen(found.stickerFields),
            audioDescriptorInMessage: S.describe(found.messageFields && found.messageFields.audioMessage, 2),
            stickerDescriptorSample: S.describe(found.stickerFields.fileSha256, 2)
        };
    }

    const upload = S.req('WAWebUploadManager');
    report.uploadManagerExports = upload ? Object.getOwnPropertyNames(upload) : null;
    report.hasEncryptAndUpload = !!upload && typeof upload.encryptAndUpload === 'function';
    const qpl = S.req('WAWebStartMediaUploadQpl');
    report.hasStartMediaUploadQpl = !!qpl && typeof qpl.startMediaUploadQpl === 'function';
    return report;
}

/**
 * Uploads the audio, patches the spec and arms the hooks for the next sticker.
 *
 * @param {{ oggB64: string, mimetype: string, seconds: number, waveform: number[] }} args
 */
async function prepare(args) {
    const S = window.__soundSticker;
    const patch = S.patchSpec();
    if (!patch.ok) throw new Error('spec patch failed: ' + patch.reason);

    const file = window.WWebJS.mediaInfoToFile({ data: args.oggB64, mimetype: args.mimetype, filename: 'sound.ogg' });
    const fileSha256 = await window.WWebJS.getFileHash(file);
    const passedKey = await window.WWebJS.generateHash(32);

    const controller = new AbortController();
    const info = await window.require('WAWebUploadManager').encryptAndUpload({
        blob: file,
        type: 'ptt',
        signal: controller.signal,
        mediaKey: passedKey,
        uploadQpl: window.require('WAWebStartMediaUploadQpl').startMediaUploadQpl({ entryPoint: 'MediaUpload' })
    });

    const url = info.url || info.clientUrl || info.deprecatedMms3Url;
    const encHash = info.encFilehash || info.fileEncSha256 || info.uploadhash;
    const key = S.resolveKey([['upload result', info.mediaKey], ['generated key', passedKey]]);
    if (!url || !info.directPath || !encHash || !key) {
        throw new Error('unexpected upload result, keys: ' + Object.keys(info).join(', ') +
            ' | url=' + !!url + ' directPath=' + !!info.directPath + ' encHash=' + !!encHash + ' key=' + !!key);
    }

    const audio = {
        url,
        mimetype: args.mimetype,
        fileSha256: S.toBytes(fileSha256),
        fileLength: file.size,
        seconds: args.seconds,
        ptt: true,
        mediaKey: key.bytes,
        fileEncSha256: S.toBytes(encHash),
        directPath: info.directPath,
        mediaKeyTimestamp: Math.floor(Date.now() / 1000),
        waveform: Uint8Array.from(args.waveform)
    };

    S.pending = { audio, fieldName: patch.fieldName, injected: 0 };
    const hooks = S.hook();
    return {
        specPatched: patch.patched,
        specModule: patch.module,
        fieldName: patch.fieldName,
        keySource: key.label,
        uploadKeys: Object.keys(info),
        hooks
    };
}

/** Removes the hooks and reports whether the audio was added to an outgoing sticker. */
function finish() {
    const S = window.__soundSticker;
    const injected = S.pending ? S.pending.injected : 0;
    S.unhook();
    S.pending = null;
    return { injected };
}

module.exports = { install, probe, prepare, finish };
