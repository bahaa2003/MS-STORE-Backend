'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const { BusinessRuleError } = require('../errors/AppError');
const invalid = () => new BusinessRuleError('File content does not match an allowed image or receipt format.', 'INVALID_FILE_CONTENT');
const validateUploadContent = async (file) => {
    const handle = await fs.open(file.path, 'r');
    const header = Buffer.alloc(128);
    try { await handle.read(header, 0, header.length, 0); } finally { await handle.close(); }
    const extension = path.extname(file.originalname).toLowerCase();
    if (extension === '.pdf') {
        if (file.mimetype !== 'application/pdf' || !/^%PDF-[12]\.\d/.test(header.toString('ascii'))) throw invalid();
        // A structural minimum only. Serve original PDFs as sandboxed
        // attachments; this does not establish malware-free content.
        const content = await fs.readFile(file.path);
        if (!content.subarray(-1024).includes(Buffer.from('%%EOF'))) throw invalid();
        return;
    }
    if (extension === '.bmp') {
        const width = header.readInt32LE(18), height = Math.abs(header.readInt32LE(22));
        const size = (await fs.stat(file.path)).size;
        const dib = header.readUInt32LE(14), offset = header.readUInt32LE(10), bits = header.readUInt16LE(28);
        const row = Math.ceil(width * bits / 32) * 4;
        if (file.mimetype !== 'image/bmp' || header.subarray(0, 2).toString() !== 'BM' || width < 1 || height < 1 || width * height > 40_000_000
            || ![40, 108, 124].includes(dib) || header.readUInt16LE(26) !== 1 || ![24, 32].includes(bits)
            || header.readUInt32LE(30) !== 0 || offset < 14 + dib || offset + row * height > size || header.readUInt32LE(2) !== size) throw invalid();
        return;
    }
    const formats = { '.jpg': 'jpeg', '.jpeg': 'jpeg', '.png': 'png', '.webp': 'webp', '.gif': 'gif' };
    try {
        const image = sharp(file.path, { failOn: 'error', limitInputPixels: 40_000_000 });
        const metadata = await image.metadata();
        if (!formats[extension] || metadata.format !== formats[extension] || file.mimetype !== `image/${metadata.format}`
            || !metadata.width || !metadata.height || metadata.width * metadata.height * (metadata.pages || 1) > 40_000_000) throw invalid();
        // Decode before publication. Keep original receipt bytes as evidence;
        // content validation must not silently rewrite a financial proof.
        await image.stats();
    } catch { throw invalid(); }
};
module.exports = { validateUploadContent };
