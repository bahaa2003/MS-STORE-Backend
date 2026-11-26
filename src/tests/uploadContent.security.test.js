'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { validateUploadContent } = require('../shared/security/uploadContent');
let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-upload-review-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });
const file = (name, mime, content) => { const target = path.join(dir, name); fs.writeFileSync(target, content); return { path: target, originalname: name, mimetype: mime }; };
test('PDF signature alone is insufficient and complete receipt bytes are preserved', async () => {
    await expect(validateUploadContent(file('bad.pdf', 'application/pdf', '%PDF-1.4 fake'))).rejects.toMatchObject({ code: 'INVALID_FILE_CONTENT' });
    const receipt = file('receipt.pdf', 'application/pdf', '%PDF-1.4\n% receipt\n%%EOF'); const before = fs.readFileSync(receipt.path);
    await validateUploadContent(receipt); expect(fs.readFileSync(receipt.path)).toEqual(before);
});
const bmp = () => {
    const value = Buffer.alloc(58); value.write('BM'); value.writeUInt32LE(58, 2); value.writeUInt32LE(54, 10); value.writeUInt32LE(40, 14);
    value.writeInt32LE(1, 18); value.writeInt32LE(1, 22); value.writeUInt16LE(1, 26); value.writeUInt16LE(24, 28); return value;
};
test('BMP validation rejects missing pixel bytes and compressed or oversized content', async () => {
    await validateUploadContent(file('valid.bmp', 'image/bmp', bmp()));
    await expect(validateUploadContent(file('truncated.bmp', 'image/bmp', bmp().subarray(0, 54)))).rejects.toMatchObject({ code: 'INVALID_FILE_CONTENT' });
    const compressed = bmp(); compressed.writeUInt32LE(1, 30);
    await expect(validateUploadContent(file('compressed.bmp', 'image/bmp', compressed))).rejects.toMatchObject({ code: 'INVALID_FILE_CONTENT' });
    const giant = bmp(); giant.writeInt32LE(40000001, 18);
    await expect(validateUploadContent(file('giant.bmp', 'image/bmp', giant))).rejects.toMatchObject({ code: 'INVALID_FILE_CONTENT' });
});
