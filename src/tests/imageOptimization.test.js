'use strict';
// Automatic optimisation of new public uploads + cache-header policy.
// Private evidence (deposit receipts / target proofs) must stay byte-identical.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const sharp = require('sharp');
const helpers = require('./testHelpers');
const { createUpload } = require('../shared/middlewares/upload');

const UPLOADS = path.join(__dirname, '..', '..', 'uploads');
const created = [];
let uploadServer; let uploadOrigin; let appServer; let appOrigin;

const track = (category, filename) => { const file = path.join(UPLOADS, category, filename); created.push(file); return file; };
const post = async (category, buffer, name, type) => {
    const form = new FormData();
    form.append('image', new Blob([buffer], { type }), name);
    const response = await fetch(`${uploadOrigin}/${category}`, { method: 'POST', body: form });
    const body = await response.json();
    if (body.file) {
        track(category, body.file.filename);
        for (const variant of [480, 800]) track(category, body.file.filename.replace(/\.webp$/, `-${variant}.webp`));
    }
    return { status: response.status, body };
};
const noise = (width, height, channels = 3) => {
    const raw = Buffer.alloc(width * height * channels);
    for (let i = 0; i < raw.length; i++) raw[i] = (Math.sin(i / 97) * 90 + 128 + (i % 13)) & 255;
    return { raw, info: { width, height, channels } };
};
const makeJpeg = async (width, height) => { const { raw, info } = noise(width, height); return sharp(raw, { raw: info }).jpeg({ quality: 95 }).withMetadata({ exif: { IFD0: { Copyright: 'privacy-test' } } }).toBuffer(); };
const makePng = async (width, height, channels = 3) => { const { raw, info } = noise(width, height, channels); return sharp(raw, { raw: info }).png().toBuffer(); };

beforeAll(async () => {
    await helpers.connectTestDB();
    const mini = express();
    for (const category of ['products', 'avatars', 'deposits']) {
        mini.post(`/${category}`, (req, res, next) => createUpload(category).single('image')(req, res, next), (req, res) => res.json({ file: req.file }));
    }
    mini.use((error, _req, res, _next) => res.status(error.statusCode || 400).json({ error: error.code || error.message }));
    await new Promise((resolve) => { uploadServer = mini.listen(0, '127.0.0.1', resolve); });
    uploadOrigin = `http://127.0.0.1:${uploadServer.address().port}`;
    const app = require('../app');
    await new Promise((resolve) => { appServer = app.listen(0, '127.0.0.1', resolve); });
    appOrigin = `http://127.0.0.1:${appServer.address().port}`;
});
afterAll(async () => {
    for (const file of created) fs.rmSync(file, { force: true });
    await new Promise((resolve) => uploadServer.close(resolve));
    await new Promise((resolve) => appServer.close(resolve));
    await helpers.disconnectTestDB();
});

describe('public image uploads are optimised automatically', () => {
    test('a large product JPEG becomes a capped WebP with responsive variants and no EXIF', async () => {
        const input = await makeJpeg(3000, 2000);
        const { status, body } = await post('products', input, 'photo.jpg', 'image/jpeg');
        expect(status).toBe(200);
        expect(body.file.filename).toMatch(/-o\.webp$/);
        expect(body.file.mimetype).toBe('image/webp');
        const stored = path.join(UPLOADS, 'products', body.file.filename);
        const meta = await sharp(stored).metadata();
        expect(meta.format).toBe('webp');
        expect(meta.width).toBe(1600);
        expect(meta.exif).toBeUndefined(); // privacy: no camera/GPS metadata is kept
        expect(fs.statSync(stored).size).toBeLessThan(input.length);
        expect(fs.statSync(stored).size).toBe(body.file.size);
        for (const width of [480, 800]) {
            const variant = path.join(UPLOADS, 'products', body.file.filename.replace(/\.webp$/, `-${width}.webp`));
            expect((await sharp(variant).metadata()).width).toBe(width);
        }
        expect(fs.existsSync(path.join(UPLOADS, 'products', body.file.filename.replace(/-o\.webp$/, '.jpg')))).toBe(false); // validated original is replaced, not kept alongside
    });

    test('small images are never upscaled, and every advertised variant still exists', async () => {
        const { body } = await post('products', await makePng(300, 200), 'small.png', 'image/png');
        const stored = path.join(UPLOADS, 'products', body.file.filename);
        const meta = await sharp(stored).metadata();
        expect(meta.width).toBeLessThanOrEqual(300);
        for (const width of [480, 800]) {
            const variant = stored.replace(/\.webp$/, `-${width}.webp`);
            expect(fs.existsSync(variant)).toBe(true); // srcset candidates must never 404
            expect((await sharp(variant).metadata()).width).toBeLessThanOrEqual(300); // and are not upscaled
        }
    });

    test('avatars are capped at 512px', async () => {
        const { body } = await post('avatars', await makePng(1200, 1200), 'me.png', 'image/png');
        expect((await sharp(path.join(UPLOADS, 'avatars', body.file.filename)).metadata()).width).toBe(512);
    });

    test('transparency is preserved', async () => {
        const { body } = await post('products', await makePng(900, 900, 4), 'alpha.png', 'image/png');
        expect((await sharp(path.join(UPLOADS, 'products', body.file.filename)).metadata()).hasAlpha).toBe(true);
    });

    test('animated/unsupported formats are stored unchanged', async () => {
        const gif = await sharp(noise(64, 64).raw, { raw: noise(64, 64).info }).gif().toBuffer();
        const { body } = await post('products', gif, 'anim.gif', 'image/gif');
        expect(body.file.filename).toMatch(/\.gif$/);
        expect(fs.readFileSync(path.join(UPLOADS, 'products', body.file.filename)).equals(gif)).toBe(true);
    });

    test('deposit receipts are NEVER rewritten: bytes stay identical (evidence + OCR)', async () => {
        const receipt = await makePng(1400, 900);
        const { body } = await post('deposits', receipt, 'receipt.png', 'image/png');
        expect(body.file.filename).toMatch(/\.png$/);
        const stored = path.join(UPLOADS, 'deposits', body.file.filename); created.push(stored);
        expect(fs.readFileSync(stored).equals(receipt)).toBe(true);
    });

    test('content validation still rejects a non-image disguised as an image', async () => {
        const { status, body } = await post('products', Buffer.from('<?php echo 1; ?>'), 'evil.jpg', 'image/jpeg');
        expect(status).toBeGreaterThanOrEqual(400);
        expect(JSON.stringify(body)).toContain('INVALID_FILE_CONTENT');
    });
});

describe('cache headers', () => {
    const get = (p) => new Promise((resolve, reject) => http.get(`${appOrigin}${p}`, { headers: { 'Accept-Encoding': 'gzip' } }, (res) => { res.resume(); res.on('end', () => resolve(res)); }).on('error', reject));

    test('catalogue images are immutable for a year; avatars are private to the browser', async () => {
        for (const [category, file] of [['products', 'cache-test-product.webp'], ['avatars', 'cache-test-avatar.webp']]) {
            fs.mkdirSync(path.join(UPLOADS, category), { recursive: true });
            fs.writeFileSync(track(category, file), await sharp(noise(8, 8).raw, { raw: noise(8, 8).info }).webp().toBuffer());
        }
        const product = await get('/uploads/products/cache-test-product.webp');
        expect(product.statusCode).toBe(200);
        expect(product.headers['cache-control']).toBe('public, max-age=31536000, immutable');
        expect(product.headers['x-content-type-options']).toBe('nosniff'); // existing hardening kept
        expect(product.headers['content-security-policy']).toContain('sandbox');
        const avatar = await get('/uploads/avatars/cache-test-avatar.webp');
        expect(avatar.headers['cache-control']).toBe('private, max-age=86400');
    });

    test('private evidence is still authenticated and never publicly cacheable', async () => {
        const response = await get('/uploads/deposits/anything.png');
        expect(response.statusCode).toBe(401);
        expect(String(response.headers['cache-control'] || '')).not.toMatch(/public|immutable/);
    });

    test('large JSON responses are gzip-compressed and stay uncacheable', async () => {
        const { Currency } = require('../modules/currency/currency.model');
        const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
        const docs = [];
        for (let i = 0; i < 80; i++) docs.push({ code: `${letters[i % 26]}${letters[Math.floor(i / 26)]}Q`, name: `Compression fixture currency number ${i}`, symbol: 'Q', platformRate: 1 + i, marketRate: 1 + i, isActive: true });
        await Currency.insertMany(docs);
        try {
            const response = await get('/api/currencies/active');
            expect(response.headers['content-encoding']).toBe('gzip');
            expect(response.headers['vary']).toMatch(/Accept-Encoding/i);
            expect(response.headers['cache-control']).toBe('private, no-store');
        } finally {
            await Currency.deleteMany({ code: { $in: docs.map((d) => d.code) } });
        }
    });
    test('API responses default to no-store so no shared cache can keep user data', async () => {
        const response = await get('/api/currencies/active');
        expect(response.headers['cache-control']).toBe('private, no-store');
        const payment = await get('/api/settings/payment');
        expect(payment.headers['cache-control']).toContain('no-store'); // routes that set their own header keep it
    });
});
