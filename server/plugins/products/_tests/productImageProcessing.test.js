import { randomBytes } from 'node:crypto';
import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import sharp from 'sharp';
import { processImage } from '../ProductImageService.js';

export const lab = Lab.script();
const { describe, it } = lab;

// specs/006-product-images US3 / SC-003: whatever the owner uploads, customers get a 4:3 card
// and a square thumb, the right way up, with no metadata, and no card over 300 KB.
describe('Product images: processing', () => {
    // Random pixels are the worst case for compression, far harder than any real photo
    async function noisyJpeg(width, height) {
        return sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
    }

    async function pixel(buffer, x, y) {
        const { data, info } = await sharp(buffer).raw().toBuffer({ resolveWithObject: true });
        const i = (y * info.width + x) * info.channels;
        return { r: data[i], g: data[i + 1], b: data[i + 2] };
    }

    it('makes a 1200×900 card and a 160×160 thumb, as WebP with no EXIF, the card at most 300 KB', { timeout: 20000 }, async () => {
        const { card, thumb } = await processImage(await noisyJpeg(4000, 3000));

        const cardMeta = await sharp(card).metadata();
        const thumbMeta = await sharp(thumb).metadata();

        expect(cardMeta).to.include({ format: 'webp', width: 1200, height: 900 });
        expect(thumbMeta).to.include({ format: 'webp', width: 160, height: 160 });
        expect(cardMeta.exif).to.not.exist();
        expect(card.length).to.be.at.most(300 * 1024);
    });

    it('turns a phone photo the right way up from its EXIF orientation', async () => {
        // A landscape frame, left half red and right half blue, tagged "rotate 90° clockwise to
        // view". Upright it's portrait with red on top, so the thumb's top-right corner must be
        // red. Unrotated, that corner would be blue.
        const left = { input: { create: { width: 200, height: 200, channels: 3, background: '#ff0000' } }, left: 0, top: 0 };
        const right = { input: { create: { width: 200, height: 200, channels: 3, background: '#0000ff' } }, left: 200, top: 0 };
        const photo = await sharp({ create: { width: 400, height: 200, channels: 3, background: '#000000' } })
            .composite([left, right])
            .jpeg()
            .withMetadata({ orientation: 6 })
            .toBuffer();

        const { thumb } = await processImage(photo);

        const topRight = await pixel(thumb, 140, 10);
        const bottomRight = await pixel(thumb, 140, 150);
        expect(topRight.r).to.be.above(200);
        expect(topRight.b).to.be.below(60);
        expect(bottomRight.b).to.be.above(200);
        expect(bottomRight.r).to.be.below(60);
    });

    it('accepts PNG and WebP', async () => {
        const base = sharp({ create: { width: 800, height: 600, channels: 3, background: '#33aa55' } });

        for(const buffer of [await base.clone().png().toBuffer(), await base.clone().webp().toBuffer()]) {
            const { card } = await processImage(buffer);
            expect((await sharp(card).metadata()).width).to.equal(1200);
        }
    });

    it('rejects random bytes and a HEIC-style file with image_unsupported_type', async () => {
        const heicLike = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), randomBytes(512)]);

        for(const buffer of [randomBytes(2048), heicLike]) {
            const err = await expect(processImage(buffer)).to.reject();
            expect(err.output.statusCode).to.equal(415);
            expect(err.data.code).to.equal('image_unsupported_type');
        }
    });
});
