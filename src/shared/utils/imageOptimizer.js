'use strict';

/**
 * imageOptimizer.js — automatic optimisation of NEW public image uploads.
 *
 * Runs after validateUploadContent (the file is already proven to be a real,
 * decodable image) and only for catalogue/public categories. Private evidence
 * (deposit receipts, target proofs) is never passed here: those bytes must stay
 * exactly as submitted.
 *
 * Output (free/open-source sharp + libvips):
 *   <name>-o.webp            main image, longest side capped, EXIF/metadata stripped
 *   <name>-o-<width>.webp    responsive variants for every width in the profile (never upscaled)
 *
 * The `-o` marker lets the frontend build a srcset ONLY for images that really
 * have variants; legacy files without the marker are served unchanged.
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');

/** Per-category sizing. `max` is the main image width cap, `variants` the extra widths. */
const PROFILES = Object.freeze({
    avatars: { max: 512, variants: [] },
    products: { max: 1600, variants: [480, 800] },
    categories: { max: 1600, variants: [480, 800] },
    payments: { max: 1200, variants: [480, 800] },
    'target-apps': { max: 1200, variants: [480, 800] },
});

const OPTIMIZABLE_FORMATS = new Set(['jpeg', 'png', 'webp']); // GIF may be animated; BMP is not decoded by sharp
const MAIN_QUALITY = 85;
const VARIANT_QUALITY = 80;
const INPUT_PIXEL_LIMIT = 40_000_000;

const webp = (pipeline, quality) => pipeline.webp({ quality, effort: 5, smartSubsample: true, alphaQuality: 90 });

/**
 * @param {{ path: string, filename: string, size: number }} file  stored upload (already validated)
 * @param {keyof typeof PROFILES} category
 * @returns {Promise<null | { filename: string, path: string, size: number, mimetype: string, variants: string[] }>}
 *          null when the file is left untouched (unsupported, already small, or any failure).
 */
const optimizeUploadedImage = async (file, category) => {
    const profile = PROFILES[category];
    if (!profile) return null;
    const created = [];
    try {
        const input = sharp(file.path, { failOn: 'error', limitInputPixels: INPUT_PIXEL_LIMIT });
        const meta = await input.metadata();
        if (!OPTIMIZABLE_FORMATS.has(meta.format) || (meta.pages || 1) > 1 || !meta.width) return null;

        const dir = path.dirname(file.path);
        const base = path.basename(file.filename, path.extname(file.filename));
        const width = Math.min(meta.width, profile.max);
        const mainName = `${base}-o.webp`;
        const mainPath = path.join(dir, mainName);

        const main = await webp(sharp(file.path, { failOn: 'error', limitInputPixels: INPUT_PIXEL_LIMIT })
            .rotate() // bake EXIF orientation in, then metadata is dropped (privacy: no GPS/device info)
            .resize({ width, withoutEnlargement: true, kernel: 'lanczos3' }), MAIN_QUALITY)
            .toBuffer();

        // Never make things worse: keep the original if re-encoding gained nothing.
        if (width === meta.width && main.length >= file.size) return null;

        await fs.writeFile(mainPath, main, { flag: 'wx' });
        created.push(mainPath);

        const variants = [];
        for (const variantWidth of profile.variants) {
            // Every advertised variant must exist: a browser does not fall back when one srcset
            // candidate 404s. withoutEnlargement keeps small images at their real size.
            const name = `${base}-o-${variantWidth}.webp`;
            const variantPath = path.join(dir, name);
            const buffer = await webp(sharp(mainPath, { failOn: 'error' }).resize({ width: variantWidth, withoutEnlargement: true, kernel: 'lanczos3' }), VARIANT_QUALITY).toBuffer();
            await fs.writeFile(variantPath, buffer, { flag: 'wx' });
            created.push(variantPath);
            variants.push(name);
        }

        await fs.unlink(file.path); // the validated original is replaced only after every output exists
        return { filename: mainName, path: mainPath, size: main.length, mimetype: 'image/webp', variants };
    } catch (error) {
        // Optimisation is best-effort: the validated original remains and the upload still succeeds.
        await Promise.all(created.map((created_) => fs.unlink(created_).catch(() => undefined)));
        if (process.env.NODE_ENV !== 'test') console.warn(`[uploads] image optimisation skipped for ${category}: ${error.message}`);
        return null;
    }
};

module.exports = { optimizeUploadedImage, PROFILES };
