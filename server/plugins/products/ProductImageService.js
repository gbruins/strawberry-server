import { randomUUID } from 'node:crypto';
import Boom from '@hapi/boom';
import sharp from 'sharp';
import db from '../../db/knex.js';
import { getProductImageStorage } from './ProductImageStorage.js';
import { tableName } from './ProductModel.js';

// specs/006-product-images research #3: every upload becomes two WebP variants, auto-rotated
// from EXIF with metadata stripped. The original isn't kept.
const VARIANTS = {
    card: { width: 1200, height: 900, quality: 80 },
    thumb: { width: 160, height: 160, quality: 75 }
};

// SC-003: no picture customers download is over 300 KB. Real photos fit at quality 80. Very
// detailed ones step down until they fit, and the lowest step is used regardless.
export const MAX_CARD_BYTES = 300 * 1024;
const CARD_QUALITY_STEPS = [80, 70, 60, 50];

const ACCEPTED_FORMATS = new Set(['jpeg', 'png', 'webp']);

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const RETURNED_COLUMNS = ['id', 'title', 'description', 'product_type', 'base_price', 'published',
    'stripe_price_id', 'stripe_product_id', 'stripe_tax_code', 'image', 'image_thumb', 'image_alt',
    'created_at', 'updated_at'];


/**
 * Checks the file really is a JPEG, PNG or WebP (by its contents, not its name or MIME label)
 * and returns the card and thumb variants as WebP buffers.
 */
export async function processImage(buffer) {
    let format;

    try {
        ({ format } = await sharp(buffer).metadata());
    }
    catch {
        format = null;
    }

    if(!ACCEPTED_FORMATS.has(format)) {
        throw Boom.unsupportedMediaType('Use a JPEG, PNG or WebP picture', { code: 'image_unsupported_type' });
    }

    const make = ({ width, height, quality }) => sharp(buffer)
        .rotate()
        .resize(width, height, { fit: 'cover' })
        .webp({ quality })
        .toBuffer();

    try {
        const [card, thumb] = await Promise.all([makeCard(buffer), make(VARIANTS.thumb)]);
        return { card, thumb };
    }
    catch {
        // The header decoded but the image data is corrupt or truncated
        throw Boom.unsupportedMediaType('This picture could not be read', { code: 'image_unsupported_type' });
    }
}


// Rotates and resizes once, then only re-encodes when a quality step is too big
async function makeCard(buffer) {
    const { width, height } = VARIANTS.card;
    const { data, info } = await sharp(buffer)
        .rotate()
        .resize(width, height, { fit: 'cover' })
        .raw()
        .toBuffer({ resolveWithObject: true });

    const raw = { raw: { width: info.width, height: info.height, channels: info.channels } };
    let card;

    for(const quality of CARD_QUALITY_STEPS) {
        card = await sharp(data, raw).webp({ quality }).toBuffer();

        if(card.length <= MAX_CARD_BYTES) {
            if(quality < 70) {
                global.logger.info('ProductImageService - very detailed picture, card encoded below quality 70', {
                    meta: { quality, bytes: card.length }
                });
            }
            return card;
        }
    }

    global.logger.warn('ProductImageService - card still over the size target at the lowest quality', { meta: { bytes: card.length } });
    return card;
}


export function folderFor(tenantId, productId) {
    return `${tenantId}/${productId}/`;
}


async function findLiveProduct(trx, productId) {
    const product = await trx(tableName).where({ id: productId }).whereNull('deleted_at').first('id');

    if(!product) {
        throw Boom.notFound('Product not found');
    }

    return product;
}


/**
 * Stores a new picture for a product and points the product at it. Storage is written before
 * the row, so a failed upload leaves the product's current picture untouched.
 */
export async function uploadForProduct({ trx = db, tenantId, productId, buffer }) {
    await findLiveProduct(trx, productId);
    const { card, thumb } = await processImage(buffer);

    const storage = getProductImageStorage();
    const name = randomUUID();
    const paths = {
        card: `${folderFor(tenantId, productId)}${name}-card.webp`,
        thumb: `${folderFor(tenantId, productId)}${name}-thumb.webp`
    };

    try {
        await storage.upload(paths.card, card, 'image/webp');
        await storage.upload(paths.thumb, thumb, 'image/webp');
    }
    catch(err) {
        global.logger.error('ProductImageService.uploadForProduct - storage upload failed', { meta: { productId, message: err.message } });
        throw Boom.badGateway('The picture could not be stored', { code: 'image_storage_failed' });
    }

    const [product] = await trx(tableName)
        .where({ id: productId })
        .update({
            image: await storage.publicUrl(paths.card),
            image_thumb: await storage.publicUrl(paths.thumb),
            updated_at: trx.fn.now()
        })
        .returning(RETURNED_COLUMNS);

    return { product, keepPaths: [paths.card, paths.thumb] };
}


/** Points a product back at no picture. Its files are removed by cleanupFolder after commit. */
export async function removeForProduct({ trx = db, productId }) {
    await findLiveProduct(trx, productId);

    const [product] = await trx(tableName)
        .where({ id: productId })
        .update({ image: null, image_thumb: null, updated_at: trx.fn.now() })
        .returning(RETURNED_COLUMNS);

    return product;
}


/**
 * Deletes every file in a product's folder except `keepPaths`. Best effort: a Storage failure is
 * logged, never thrown, because the product row is already correct and the next upload's
 * cleanup sweeps up anything left behind (research #5).
 */
export async function cleanupFolder(tenantId, productId, keepPaths = []) {
    try {
        const storage = getProductImageStorage();
        const keep = new Set(keepPaths);
        const stale = (await storage.listFolder(folderFor(tenantId, productId))).filter((path) => !keep.has(path));

        await storage.removePaths(stale);
    }
    catch(err) {
        global.logger.error('ProductImageService.cleanupFolder - could not delete old pictures', {
            meta: { tenantId, productId, message: err.message }
        });
    }
}


/**
 * Queues cleanupFolder to run once the response has gone out, and only if the request
 * succeeded (runQueuedCleanup, registered as onPostResponse in ./index.js). The request's
 * transaction commits in onPreResponse, so this never deletes files that a rolled-back row
 * still points at.
 */
export function cleanupFolderAfterResponse(request, productId, keepPaths = []) {
    request.app.productImageCleanup = { tenantId: request.app.tenantId, productId, keepPaths };
}


export function runQueuedCleanup(request, h) {
    const queued = request.app.productImageCleanup;
    const response = request.response;
    const status = response?.isBoom ? response.output.statusCode : response?.statusCode;

    if(queued && status && status < 400) {
        cleanupFolder(queued.tenantId, queued.productId, queued.keepPaths);
    }

    return h.continue;
}
