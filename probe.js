'use strict';

/**
 * Diagnostic: logs in (QR the first time), inspects the WhatsApp Web build and
 * writes `probe-report.json`. Nothing is sent to anyone.
 *
 *   node probe.js
 */

const fs = require('node:fs');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const { probe } = require('./sound-sticker');

const client = new Client({
    authStrategy: new LocalAuth({ dataPath: '.wwebjs_auth' }),
    puppeteer: { headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] }
});

client.on('qr', (qr) => qrcode.generate(qr, { small: true }));

client.on('ready', async () => {
    try {
        const report = await probe(client);
        report.wwebjsVersion = require('whatsapp-web.js/package.json').version;
        report.waWebVersion = await client.getWWebVersion().catch(() => null);
        fs.writeFileSync('probe-report.json', JSON.stringify(report, null, 2));
        console.log(JSON.stringify(report, null, 2));
        console.log('\nSaved to probe-report.json (contains no personal data).');
    } catch (error) {
        console.error('probe failed:', error);
    } finally {
        await client.destroy();
        process.exit(0);
    }
});

client.initialize();
