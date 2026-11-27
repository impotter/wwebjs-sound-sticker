'use strict';

/**
 * Minimal example: send a video with the caption `!a` to the linked account and
 * the bot replies with a sticker that plays the video's sound when tapped.
 *
 *   node bot.example.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const { buildSoundSticker, sendSoundSticker } = require('./sound-sticker');
const { assertFfmpegReady } = require('./lib/media/ffmpeg');

const COMMAND = '!a';

// 'message_create' can fire more than once for the same message (notably in the
// "Message yourself" chat), so remember which message ids were already handled.
const handled = new Set();
function alreadyHandled(id) {
    if (handled.has(id)) return true;
    handled.add(id);
    if (handled.size > 500) handled.delete(handled.values().next().value);
    return false;
}

const client = new Client({
    authStrategy: new LocalAuth({ dataPath: '.wwebjs_auth' }),
    puppeteer: { headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] }
});

client.on('qr', (qr) => qrcode.generate(qr, { small: true }));
client.on('ready', async () => console.log('Ready.', await assertFfmpegReady()));

// 'message_create' also fires for messages you send yourself ("Message yourself" chat).
client.on('message_create', async (msg) => {
    const id = msg.id._serialized;
    console.log(`[msg] id=${id} type=${msg.type} fromMe=${msg.fromMe} body=${JSON.stringify((msg.body || '').slice(0, 30))}`);
    if (msg.type !== 'video' || (msg.body || '').trim().toLowerCase() !== COMMAND) return;
    if (alreadyHandled(id)) {
        console.log(`[msg] duplicate event for ${id}, ignored`);
        return;
    }
    console.log('[msg] !a video received, processing...');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sound-sticker-'));
    try {
        const media = await msg.downloadMedia();
        if (!media) throw new Error('could not download the video');
        const video = path.join(dir, 'input.mp4');
        fs.writeFileSync(video, Buffer.from(media.data, 'base64'));

        const made = await buildSoundSticker(video, dir);
        const chat = await msg.getChat();
        const result = await sendSoundSticker(client, chat.id._serialized, made, { quotedMessageId: msg.id._serialized });

        if (!result.audioEmbedded) {
            await msg.reply('The sticker was sent without sound (this WhatsApp Web build is not supported yet).');
        }
    } catch (error) {
        console.error('failed:', error);
        await msg.reply(String(error.message).startsWith('NO_AUDIO')
            ? 'That video has no audio.'
            : 'Could not make the sticker.').catch(() => {});
    } finally {
        fs.rmSync(dir, { recursive: true, force: true }); // never keep other people's videos
    }
});

client.initialize();