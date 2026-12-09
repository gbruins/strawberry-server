import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import sharp from 'sharp';
import { init } from '../../../index.js';
import { createTestTenant, ownerQuery } from '../../../utils/testHelpers.js';
import db from '../../../db/knex.js';
import { setProductImageStorage } from '../ProductImageStorage.js';
import { makeFakeProductImageStorage } from './fakeProductImageStorage.js';

export const lab = Lab.script();
const { describe, it, before, after, beforeEach } = lab;

// specs/006-product-images contracts/product-image-api.md: PUT /product/image
describe('Product images: upload', () => {
    let server;
    let tenantA;
    let tenantB;
    let storage;
    let jpeg;

    const BOUNDARY = '----strawberryTestBoundary';

    function multipart(buffer, { field = 'file', filename = 'pie.jpg', contentType = 'image/jpeg' } = {}) {
        const head = Buffer.from(
            `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\n`
            + `Content-Type: ${contentType}\r\n\r\n`
        );
        return Buffer.concat([head, buffer, Buffer.from(`\r\n--${BOUNDARY}--\r\n`)]);
    }

    function asTenant(tenantId) {
        return { strategy: 'adminBearer', credentials: { tenant_id: tenantId, role: 'owner', is_platform_staff: false } };
    }

    function upload(productId, body, extra = {}) {
        return server.inject({
            method: 'PUT',
            url: `/api/v1/product/image?id=${productId}`,
            headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
            payload: body,
            ...extra
        });
    }

    before({ timeout: 20000 }, async () => {
        server = await init();
        tenantA = await createTestTenant({ name: '006 Images Tenant A', product: { title: 'Margherita' }, withApiKey: true });
        tenantB = await createTestTenant({ name: '006 Images Tenant B', product: { title: 'Pepperoni' } });
        jpeg = await sharp({ create: { width: 2000, height: 1500, channels: 3, background: '#cc3322' } }).jpeg().toBuffer();
        await db.raw('SELECT 1');
    });

    after({ timeout: 10000 }, async () => {
        setProductImageStorage();
        await tenantA.cleanup();
        await tenantB.cleanup();
        await server.stop();
    });

    beforeEach(() => {
        storage = makeFakeProductImageStorage();
        setProductImageStorage(storage);
    });

    it('stores a card and a thumb under the tenant/product folder and saves their URLs', async () => {
        const res = await upload(tenantA.product.id, multipart(jpeg), { auth: asTenant(tenantA.tenantId) });

        expect(res.statusCode).to.equal(200);

        const folder = `${tenantA.tenantId}/${tenantA.product.id}/`;
        const { image, image_thumb } = res.result.data;
        expect(image).to.startWith(`https://storage.test/product-images/${folder}`);
        expect(image).to.endWith('-card.webp');
        expect(image_thumb).to.endWith('-thumb.webp');

        const paths = [...storage.objects.keys()];
        expect(paths.length).to.equal(2);
        paths.forEach((path) => expect(path).to.startWith(folder));

        const card = await sharp(storage.objects.get(paths.find((p) => p.endsWith('-card.webp'))).buffer).metadata();
        expect(card).to.include({ format: 'webp', width: 1200, height: 900 });

        const row = await ownerQuery('products').where({ id: tenantA.product.id }).first('image', 'image_thumb');
        expect(row).to.equal({ image, image_thumb });
    });

    it('400s with image_missing when there is no file part', async () => {
        const res = await upload(tenantA.product.id, multipart(jpeg, { field: 'other' }), { auth: asTenant(tenantA.tenantId) });

        expect(res.statusCode).to.equal(400);
        expect(res.result.data.code).to.equal('image_missing');
        expect(storage.objects.size).to.equal(0);
    });

    it('415s with image_unsupported_type for a file that is not a JPEG, PNG or WebP', async () => {
        const pdf = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\n%%EOF');
        const res = await upload(tenantA.product.id, multipart(pdf, { filename: 'menu.jpg' }), { auth: asTenant(tenantA.tenantId) });

        expect(res.statusCode).to.equal(415);
        expect(res.result.data.code).to.equal('image_unsupported_type');
        expect(storage.objects.size).to.equal(0);
    });

    it('413s with image_too_large over 10 MB', async () => {
        const huge = Buffer.alloc(11 * 1024 * 1024, 1);
        const res = await upload(tenantA.product.id, multipart(huge), { auth: asTenant(tenantA.tenantId) });

        expect(res.statusCode).to.equal(413);
        expect(res.result.data.code).to.equal('image_too_large');
        expect(storage.objects.size).to.equal(0);
    });

    it('401s for the storefront store key', async () => {
        const res = await upload(tenantA.product.id, multipart(jpeg), {
            headers: {
                'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
                Authorization: `Basic ${Buffer.from(`store:${tenantA.apiKey}`).toString('base64')}`
            }
        });

        expect(res.statusCode).to.equal(401);
        expect(storage.objects.size).to.equal(0);
    });

    it("404s when a tenant targets another tenant's product, and writes nothing", async () => {
        const res = await upload(tenantA.product.id, multipart(jpeg), { auth: asTenant(tenantB.tenantId) });

        expect(res.statusCode).to.equal(404);
        expect(storage.objects.size).to.equal(0);
    });

    it('404s for a soft-deleted product', async () => {
        const [gone] = await ownerQuery('products')
            .insert({ tenant_id: tenantA.tenantId, title: 'Retired pie', published: false, product_type: tenantA.pizzaType, deleted_at: new Date() })
            .returning('id');

        const res = await upload(gone.id, multipart(jpeg), { auth: asTenant(tenantA.tenantId) });

        expect(res.statusCode).to.equal(404);
    });

    it('502s with the product unchanged when Storage fails', async () => {
        const before = await ownerQuery('products').where({ id: tenantA.product.id }).first('image', 'image_thumb');
        storage.failUpload = true;

        const res = await upload(tenantA.product.id, multipart(jpeg), { auth: asTenant(tenantA.tenantId) });

        expect(res.statusCode).to.equal(502);
        expect(await ownerQuery('products').where({ id: tenantA.product.id }).first('image', 'image_thumb')).to.equal(before);
    });

    it('PUT /product rejects image URLs but accepts image_alt, storing an empty one as null', async () => {
        const auth = asTenant(tenantA.tenantId);
        const id = tenantA.product.id;

        const withUrl = await server.inject({ method: 'PUT', url: '/api/v1/product', auth, payload: { id, image: 'https://evil.test/x.jpg' } });
        expect(withUrl.statusCode).to.equal(400);

        const withAlt = await server.inject({ method: 'PUT', url: '/api/v1/product', auth, payload: { id, image_alt: 'A blistered margherita' } });
        expect(withAlt.statusCode).to.equal(200);
        expect(withAlt.result.data.image_alt).to.equal('A blistered margherita');

        const cleared = await server.inject({ method: 'PUT', url: '/api/v1/product', auth, payload: { id, image_alt: '' } });
        expect(cleared.statusCode).to.equal(200);
        expect(cleared.result.data.image_alt).to.equal(null);
    });

    // US2: replace, remove and delete cleanup. Cleanup runs after the response (once the
    // transaction has committed), so these wait for it rather than asserting straight away.
    async function eventually(check, ms = 2000) {
        const until = Date.now() + ms;

        while(!check()) {
            if(Date.now() > until) {
                throw new Error('condition not met in time');
            }
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
    }

    function removeImage(productId, tenantId) {
        return server.inject({ method: 'DELETE', url: `/api/v1/product/image?id=${productId}`, auth: asTenant(tenantId) });
    }

    it('replacing a picture keeps only the new pair, at new URLs', async () => {
        const auth = asTenant(tenantA.tenantId);
        const first = await upload(tenantA.product.id, multipart(jpeg), { auth });
        const second = await upload(tenantA.product.id, multipart(jpeg), { auth });

        expect(second.statusCode).to.equal(200);
        expect(second.result.data.image).to.not.equal(first.result.data.image);

        await eventually(() => storage.objects.size === 2);
        const kept = [...storage.objects.keys()].map((path) => `https://storage.test/product-images/${path}`).sort();
        expect(kept).to.equal([second.result.data.image, second.result.data.image_thumb].sort());
    });

    it('a Storage failure during cleanup still returns 200 with the new picture', async () => {
        const auth = asTenant(tenantA.tenantId);
        await upload(tenantA.product.id, multipart(jpeg), { auth });
        storage.failRemove = true;

        const res = await upload(tenantA.product.id, multipart(jpeg), { auth });

        expect(res.statusCode).to.equal(200);
        expect((await ownerQuery('products').where({ id: tenantA.product.id }).first('image')).image).to.equal(res.result.data.image);
    });

    it('DELETE /product/image clears the URLs and empties the folder, and is idempotent', async () => {
        await upload(tenantA.product.id, multipart(jpeg), { auth: asTenant(tenantA.tenantId) });

        const res = await removeImage(tenantA.product.id, tenantA.tenantId);

        expect(res.statusCode).to.equal(200);
        expect(res.result.data).to.include({ image: null, image_thumb: null });
        await eventually(() => storage.objects.size === 0);

        const again = await removeImage(tenantA.product.id, tenantA.tenantId);
        expect(again.statusCode).to.equal(200);
    });

    it("DELETE /product/image 404s for another tenant's product and leaves its files", async () => {
        await upload(tenantA.product.id, multipart(jpeg), { auth: asTenant(tenantA.tenantId) });

        const res = await removeImage(tenantA.product.id, tenantB.tenantId);

        expect(res.statusCode).to.equal(404);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(storage.objects.size).to.equal(2);
    });

    it('deleting a product removes its pictures', async () => {
        const [doomed] = await ownerQuery('products')
            .insert({ tenant_id: tenantA.tenantId, title: 'Seasonal pie', published: true, product_type: tenantA.pizzaType })
            .returning('id');
        await upload(doomed.id, multipart(jpeg), { auth: asTenant(tenantA.tenantId) });
        expect(storage.objects.size).to.equal(2);

        const res = await server.inject({ method: 'DELETE', url: `/api/v1/product?id=${doomed.id}`, auth: asTenant(tenantA.tenantId) });

        expect(res.statusCode).to.equal(200);
        await eventually(() => storage.objects.size === 0);
        expect(await ownerQuery('products').where({ id: doomed.id }).first('image', 'image_thumb')).to.equal({ image: null, image_thumb: null });
    });
});
