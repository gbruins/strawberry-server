import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import { init } from '../../../index.js';
import { addProductType, createTestTenant, ownerQuery } from '../../../utils/testHelpers.js';
import db from '../../../db/knex.js';

export const lab = Lab.script();
const { describe, it, before, after } = lab;

// T-equivalent for switching /cart/checkout from a Stripe-hosted redirect to Stripe's Embedded
// Checkout: no test existed for this route at all before this change (confirmed by searching
// the repo). Hits the real Stripe test-mode API (STRIPE_SECRET_KEY in .env is a real sk_test_
// key), consistent with this project's no-mocks testing practice — same reasoning as the
// Postmark POSTMARK_API_TEST sandbox token used elsewhere.
//
// The cart's product is deliberately NOT a "pizza" product_type: ServiceStock.js's
// countCartPizzas() only counts products whose product_type joins to a product_types row with
// slug 'pizza', so a non-pizza product makes reserveCheckoutStock() skip its
// inventory/per-order-limit checks entirely (pizzas === 0), needing only an open service window
// to exist — the minimal fixture for exercising checkout session creation itself, which is what
// this file tests, not the stock-limit logic (already covered elsewhere).
describe('POST /api/v1/cart/checkout', () => {
    let server;
    let tenant;
    let product;
    let service;

    function authHeader(apiKey) {
        return { Authorization: `Basic ${Buffer.from(`store:${apiKey}`).toString('base64')}` };
    }

    async function createCartWithItem() {
        const cartRes = await server.inject({ method: 'POST', url: '/api/v1/cart', headers: authHeader(tenant.apiKey), payload: {} });
        const cartId = cartRes.result.data.id;
        const cartToken = cartRes.result.data.cart_token;

        await ownerQuery('cart_items').insert({
            tenant_id: tenant.tenantId,
            cart_id: cartId,
            qty: 1,
            product: { id: product.id, title: product.title, base_price: product.base_price }
        });

        return { cartId, cartToken };
    }

    before({ timeout: 20000 }, async () => {
        server = await init();
        tenant = await createTestTenant({ name: 'Embedded checkout test tenant', withApiKey: true });

        [product] = await ownerQuery('products').insert({
            tenant_id: tenant.tenantId,
            title: 'Test Pizza',
            published: true,
            base_price: 1500,
            product_type: await addProductType(tenant.tenantId, { name: 'Other', slug: 'other' })
        }).returning('*');

        const [menu] = await ownerQuery('service_menus').insert({
            tenant_id: tenant.tenantId,
            title: 'Checkout test menu',
            published: true
        }).returning('*');

        await ownerQuery('service_menu_products').insert({
            tenant_id: tenant.tenantId,
            service_menu_id: menu.id,
            product_id: product.id,
            ordinal: 1
        });

        [service] = await ownerQuery('service').insert({
            tenant_id: tenant.tenantId,
            start_at: new Date(Date.now() - 60 * 60 * 1000),
            end_at: new Date(Date.now() + 60 * 60 * 1000),
            inventory_count: 50,
            service_menu_id: menu.id
        }).returning('*');

        await db.raw('SELECT 1');
    });

    after({ timeout: 10000 }, async () => {
        await ownerQuery('cart_items').where({ tenant_id: tenant.tenantId }).del();
        await ownerQuery('carts').where({ tenant_id: tenant.tenantId }).del();
        await ownerQuery('service').where({ id: service.id }).del();
        await ownerQuery('service_menu_products').where({ tenant_id: tenant.tenantId }).del();
        await ownerQuery('service_menus').where({ tenant_id: tenant.tenantId }).del();
        await ownerQuery('products').where({ id: product.id }).del();
        await tenant.cleanup();
        await server.stop();
    });

    it('creates a real embedded Checkout Session and returns a client_secret, not a url', { timeout: 20000 }, async () => {
        const { cartId, cartToken } = await createCartWithItem();

        const res = await server.inject({
            method: 'POST',
            url: '/api/v1/cart/checkout',
            headers: { ...authHeader(tenant.apiKey), 'x-cart-token': cartToken },
            payload: { id: cartId }
        });

        expect(res.statusCode).to.equal(200);
        expect(res.result.data.client_secret).to.exist();
        expect(typeof res.result.data.client_secret).to.equal('string');
        expect(res.result.data.url).to.not.exist();

        const cart = await ownerQuery('carts').where({ id: cartId }).first();
        expect(cart.stripe_order_id).to.startWith('cs_test_');
        expect(cart.checkout_expires_at).to.exist();
    });

    it('hands back the same session (same client_secret) when checkout is requested twice', { timeout: 20000 }, async () => {
        const { cartId, cartToken } = await createCartWithItem();
        const headers = { ...authHeader(tenant.apiKey), 'x-cart-token': cartToken };

        const first = await server.inject({ method: 'POST', url: '/api/v1/cart/checkout', headers, payload: { id: cartId } });
        const second = await server.inject({ method: 'POST', url: '/api/v1/cart/checkout', headers, payload: { id: cartId } });

        expect(first.statusCode).to.equal(200);
        expect(second.statusCode).to.equal(200);
        expect(second.result.data.client_secret).to.equal(first.result.data.client_secret);
    });

    // Exercises createCheckout's pg_advisory_xact_lock directly: two `server.inject()` calls
    // each open their own real transaction/connection (same as two separate server instances
    // would), so firing them together via Promise.all is genuine cross-connection DB
    // concurrency, not just two sequential in-process calls. Without the lock serializing them,
    // both could read the cart's stripe_order_id as null before either writes it and each
    // create its own Stripe session — a real double-session bug, not a hypothetical one.
    it('serializes two simultaneous checkout requests for the same cart into a single session', { timeout: 20000 }, async () => {
        const { cartId, cartToken } = await createCartWithItem();
        const headers = { ...authHeader(tenant.apiKey), 'x-cart-token': cartToken };

        const [first, second] = await Promise.all([
            server.inject({ method: 'POST', url: '/api/v1/cart/checkout', headers, payload: { id: cartId } }),
            server.inject({ method: 'POST', url: '/api/v1/cart/checkout', headers, payload: { id: cartId } })
        ]);

        expect(first.statusCode).to.equal(200);
        expect(second.statusCode).to.equal(200);
        expect(second.result.data.client_secret).to.equal(first.result.data.client_secret);

        const cart = await ownerQuery('carts').where({ id: cartId }).first();
        expect(cart.stripe_order_id).to.startWith('cs_test_');
    });

    // specs/007-admin-dashboard: the funnel counts carts that ever started checkout, so the
    // first attempt's time must survive a cancel (which clears stripe_order_id) and a retry
    it('records when checkout first started, and keeps it through a cancel and a retry', { timeout: 30000 }, async () => {
        const { cartId, cartToken } = await createCartWithItem();
        const headers = { ...authHeader(tenant.apiKey), 'x-cart-token': cartToken };

        const before = await ownerQuery('carts').where({ id: cartId }).first();
        expect(before.checkout_started_at).to.be.null();

        await server.inject({ method: 'POST', url: '/api/v1/cart/checkout', headers, payload: { id: cartId } });
        const started = await ownerQuery('carts').where({ id: cartId }).first();
        expect(started.checkout_started_at).to.be.a.date();

        const cancel = await server.inject({ method: 'POST', url: '/api/v1/cart/checkout/cancel', headers, payload: { id: cartId } });
        expect(cancel.statusCode).to.equal(200);
        const cancelled = await ownerQuery('carts').where({ id: cartId }).first();
        expect(cancelled.stripe_order_id).to.be.null();
        expect(cancelled.checkout_started_at).to.equal(started.checkout_started_at);

        const retry = await server.inject({ method: 'POST', url: '/api/v1/cart/checkout', headers, payload: { id: cartId } });
        expect(retry.statusCode).to.equal(200);
        const retried = await ownerQuery('carts').where({ id: cartId }).first();
        expect(retried.stripe_order_id).to.not.equal(started.stripe_order_id);
        expect(retried.checkout_started_at).to.equal(started.checkout_started_at);
    });

    // specs/008-admin-refunds (research R1): refunds price items at what Stripe charged, which
    // is the product's price at checkout, not the snapshot taken when the item was added
    it('records the unit price charged at checkout, even when the cart snapshot is stale', { timeout: 30000 }, async () => {
        const { cartId, cartToken } = await createCartWithItem();
        await ownerQuery('products').where({ id: product.id }).update({ base_price: 1700 });

        try {
            const res = await server.inject({
                method: 'POST',
                url: '/api/v1/cart/checkout',
                headers: { ...authHeader(tenant.apiKey), 'x-cart-token': cartToken },
                payload: { id: cartId }
            });
            expect(res.statusCode).to.equal(200);

            const items = await ownerQuery('cart_items').where({ cart_id: cartId });
            expect(items).to.have.length(1);
            expect(items[0].product.base_price).to.equal(1500);     // the stale snapshot
            expect(items[0].charged_unit_amount).to.equal(1700);    // what Stripe will charge
        }
        finally {
            await ownerQuery('products').where({ id: product.id }).update({ base_price: 1500 });
        }
    });

    describe('GET /api/v1/orders/confirmation', () => {
        async function startCheckout() {
            const { cartId, cartToken } = await createCartWithItem();
            await server.inject({
                method: 'POST',
                url: '/api/v1/cart/checkout',
                headers: { ...authHeader(tenant.apiKey), 'x-cart-token': cartToken },
                payload: { id: cartId }
            });
            const cart = await ownerQuery('carts').where({ id: cartId }).first();
            return { cartId, sessionId: cart.stripe_order_id };
        }

        const confirmation = (sessionId) => server.inject({
            method: 'GET',
            url: `/api/v1/orders/confirmation?session_id=${encodeURIComponent(sessionId)}`,
            // No cart token on purpose: the session id alone must be enough, so the page still
            // works after a refresh or once the browser has forgotten the cart.
            headers: authHeader(tenant.apiKey)
        });

        it('reports a still-unpaid session as pending', { timeout: 20000 }, async () => {
            const { sessionId } = await startCheckout();

            const res = await confirmation(sessionId);

            expect(res.statusCode).to.equal(200);
            expect(res.result.data).to.equal({ status: 'pending' });
        });

        it('returns the pickup code and order contents once the cart is closed', { timeout: 20000 }, async () => {
            const { cartId, sessionId } = await startCheckout();
            await ownerQuery('carts').where({ id: cartId }).update({
                closed_at: new Date(),
                pickup_code: 417,
                billing_email: 'jane@example.com',
                kitchen_status: 'queued',
                kitchen_status_updated_at: new Date()
            });

            const res = await confirmation(sessionId);

            expect(res.statusCode).to.equal(200);
            expect(res.result.data.status).to.equal('complete');
            expect(res.result.data.pickup_code).to.equal(417);
            expect(res.result.data.billing_email).to.equal('jane@example.com');
            expect(res.result.data.items).to.have.length(1);
            expect(res.result.data.items[0]).to.include({ title: 'Test Pizza', qty: 1 });
            expect(res.result.data.grand_total).to.be.a.number();
            // The wait estimate fields (specs/009-wait-estimate). This test's product isn't a
            // pizza, so there's no wait to estimate; queueEstimate.test.js covers the numbers.
            expect(res.result.data).to.include({ kitchen_status: 'queued', orders_ahead: 0, wait_minutes: null, estimated_ready_at: null });
        });

        it('404s for an unknown or malformed session id', async () => {
            expect((await confirmation('cs_test_does_not_exist')).statusCode).to.equal(404);
            expect((await confirmation('not-a-session')).statusCode).to.equal(404);
        });
    });

    it('GET /services/next includes the shop pickup details and product images', async () => {
        await ownerQuery('tenants').where({ id: tenant.tenantId }).update({ address_line1: '1 Oven Way', address_city: 'Portland' });
        await ownerQuery('products').where({ id: product.id }).update({ image: 'https://example.com/pie.jpg' });

        const res = await server.inject({ method: 'GET', url: '/api/v1/services/next', headers: authHeader(tenant.apiKey) });

        expect(res.statusCode).to.equal(200);
        expect(res.result.data.shop).to.include({ name: 'Embedded checkout test tenant', address_line1: '1 Oven Way', address_city: 'Portland' });
        expect(res.result.data.menu.products[0].image).to.equal('https://example.com/pie.jpg');
    });

    // specs/006-product-images FR-011/FR-012: menu alt text and cart thumbnails
    it('returns image_alt on the menu and image_thumb/image_alt on cart lines', async () => {
        await ownerQuery('products').where({ id: product.id }).update({
            image_thumb: 'https://example.com/pie-thumb.webp',
            image_alt: 'A pie fresh from the oven'
        });

        const menuRes = await server.inject({ method: 'GET', url: '/api/v1/services/next', headers: authHeader(tenant.apiKey) });
        expect(menuRes.result.data.menu.products[0].image_alt).to.equal('A pie fresh from the oven');

        const { cartId, cartToken } = await createCartWithItem();
        const cartRes = await server.inject({
            method: 'GET',
            url: `/api/v1/cart?id=${cartId}`,
            headers: { ...authHeader(tenant.apiKey), 'x-cart-token': cartToken }
        });

        expect(cartRes.statusCode).to.equal(200);
        expect(cartRes.result.data.cart_items[0].product).to.include({
            image_thumb: 'https://example.com/pie-thumb.webp',
            image_alt: 'A pie fresh from the oven'
        });
    });
});
