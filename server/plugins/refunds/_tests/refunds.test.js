import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import crypto from 'node:crypto';
import { init } from '../../../index.js';
import { addProductType, createTestTenant, deleteTestTenant, ownerQuery } from '../../../utils/testHelpers.js';
import { setStripeRefundClient } from '../stripeRefunds.js';
import { setRefundEmailSender } from '../refundEmails.js';
import { makeFakeStripeRefunds } from './fakeStripeRefunds.js';

export const lab = Lab.script();
const { describe, it, before, after } = lab;

// Refunds from the admin (selloutPizza/specs/008-admin-refunds). Stripe is the in-memory fake,
// so failures, races and repeats can be forced; emails are captured instead of sent.

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

let server;
let stripe;
const emails = [];
let emailFails = false;
const shops = [];

const adminAuth = (tenantId, email = 'owner@example.com') => ({
    strategy: 'adminBearer',
    credentials: { id: crypto.randomUUID(), email, tenant_id: tenantId, role: 'owner', is_platform_staff: false }
});

/**
 * A shop with a $20.00 pizza (Margherita) and a $3.00 drink (Lemonade), and helpers to add
 * services, paid orders, and call the refund routes as its owner.
 */
async function makeShop(name = 'Refunds test') {
    const tenant = await createTestTenant({ name: `${name} ${Date.now()}`, withApiKey: true, product: { title: 'Margherita', base_price: 2000 } });
    shops.push(tenant.tenantId);

    const pizza = tenant.product;
    const [drink] = await ownerQuery('products').insert({
        tenant_id: tenant.tenantId, title: 'Lemonade', published: true, base_price: 300, product_type: await addProductType(tenant.tenantId)
    }).returning('*');

    async function addService({ startAt = new Date(Date.now() - 30 * MIN), durationMs = 3 * HOUR, inventory = 10 } = {}) {
        const [service] = await ownerQuery('service').insert({
            tenant_id: tenant.tenantId, start_at: startAt, end_at: new Date(startAt.getTime() + durationMs), inventory_count: inventory, max_per_order: 10
        }).returning('*');
        return service;
    }

    /** A paid order: `items` are [product, qty]; tax in cents; pass paidTotal: null for an order paid before this feature. */
    async function paidCart({ service = null, items = [[pizza, 2], [drink, 1]], tax = 387, email = 'jane@example.com', paidTotal, kitchen = 'queued' } = {}) {
        const subtotal = items.reduce((sum, [product, qty]) => sum + product.base_price * qty, 0);
        const [cart] = await ownerQuery('carts').insert({
            tenant_id: tenant.tenantId,
            service_id: service?.id ?? null,
            closed_at: new Date(),
            sales_tax: tax,
            paid_subtotal: paidTotal === null ? null : subtotal,
            paid_total: paidTotal === null ? null : subtotal + tax,
            stripe_payment_intent_id: `pi_test_${crypto.randomUUID().replace(/-/g, '')}`,
            billing_email: email,
            pickup_code: 100 + Math.floor(Math.random() * 800),
            kitchen_status: kitchen,
            kitchen_status_updated_at: new Date()
        }).returning('*');

        const cartItems = await ownerQuery('cart_items').insert(items.map(([product, qty]) => ({
            tenant_id: tenant.tenantId,
            cart_id: cart.id,
            qty,
            charged_unit_amount: product.base_price,
            product: { id: product.id, title: product.title, base_price: product.base_price }
        }))).returning('*');

        return { ...cart, items: cartItems, subtotal, total: subtotal + tax };
    }

    const state = (cartId) => server.inject({ method: 'GET', url: `/api/v1/cart/refunds?id=${cartId}`, auth: adminAuth(tenant.tenantId) });
    const preview = (payload) => server.inject({ method: 'POST', url: '/api/v1/cart/refund/preview', auth: adminAuth(tenant.tenantId), payload });
    const refund = (payload) => server.inject({
        method: 'POST', url: '/api/v1/cart/refund', auth: adminAuth(tenant.tenantId), payload: { request_id: crypto.randomUUID(), ...payload }
    });
    const remaining = async () => (await server.inject({
        method: 'GET', url: '/api/v1/services/next', headers: { Authorization: `Basic ${Buffer.from(`store:${tenant.apiKey}`).toString('base64')}` }
    })).result.data.remaining;

    return { ...tenant, pizza, drink, addService, paidCart, state, preview, refund, remaining };
}

const lineOf = (cart, product) => cart.items.find((i) => i.product.id === product.id);

/** The post-commit email is sent after the response; wait for its status to be recorded. */
async function emailStatus(refundId) {
    for (let i = 0; i < 40; i++) {
        const row = await ownerQuery('refunds').where({ id: refundId }).first('email_status');
        if (row?.email_status) return row.email_status;
        await new Promise((r) => setTimeout(r, 50));
    }
    return null;
}

before({ timeout: 20000 }, async () => {
    server = await init();
    stripe = makeFakeStripeRefunds();
    setStripeRefundClient(stripe);
    setRefundEmailSender(async (email) => {
        if (emailFails) throw new Error('Postmark is down');
        emails.push(email);
    });
});

after({ timeout: 30000 }, async () => {
    setStripeRefundClient(null);
    setRefundEmailSender(null);
    for (const tenantId of shops) {
        await ownerQuery('refund_items').where({ tenant_id: tenantId }).del();
        await ownerQuery('refunds').where({ tenant_id: tenantId }).del();
        await deleteTestTenant(tenantId);
    }
});


describe('Refunds: access and order state', () => {
    let shop;
    let other;
    let cart;

    before({ timeout: 20000 }, async () => {
        shop = await makeShop('Refund access');
        other = await makeShop('Refund other shop');
        cart = await shop.paidCart();
    });

    it('refuses no session, the storefront key and kitchen stations', async () => {
        const url = `/api/v1/cart/refunds?id=${cart.id}`;
        const storeKey = { Authorization: `Basic ${Buffer.from(`store:${shop.apiKey}`).toString('base64')}` };

        expect((await server.inject({ method: 'GET', url })).statusCode).to.equal(401);
        expect((await server.inject({ method: 'GET', url, headers: storeKey })).statusCode).to.equal(401);
        expect((await server.inject({ method: 'POST', url: '/api/v1/cart/refund', headers: storeKey, payload: { id: cart.id, kind: 'full', request_id: crypto.randomUUID() } })).statusCode).to.equal(401);

        const station = await server.inject({ method: 'POST', url: '/api/v1/kitchen/stations', auth: adminAuth(shop.tenantId), payload: { name: 'Pass', pin: '4321' } });
        const login = await server.inject({ method: 'POST', url: '/api/v1/kitchen/session', payload: { station_code: station.result.data.station_code, pin: '4321' } });
        const stationBearer = { Authorization: `Bearer ${login.result.data.station_session_token}` };
        expect((await server.inject({ method: 'GET', url, headers: stationBearer })).statusCode).to.equal(401);
    });

    it('hides another shop\'s order', async () => {
        const res = await server.inject({ method: 'GET', url: `/api/v1/cart/refunds?id=${cart.id}`, auth: adminAuth(other.tenantId) });
        expect(res.statusCode).to.equal(404);
    });

    it('describes a paid order with nothing refunded yet', async () => {
        const res = await shop.state(cart.id);

        expect(res.statusCode).to.equal(200);
        expect(res.result.data).to.include({ paid_total: 4687, paid_subtotal: 4300, sales_tax: 387, refunded_total: 0, refundable: 4687, refund_state: null, service_running: false, can_restock: false });
        expect(res.result.data.refunds).to.equal([]);
        expect(res.result.data.items.map((i) => [i.title, i.qty, i.refundable_qty, i.unit_amount, i.is_pizza])).to.include([
            ['Margherita', 2, 2, 2000, true],
            ['Lemonade', 1, 1, 300, false]
        ]);
    });

    it('refuses an order that was never paid', async () => {
        const [open] = await ownerQuery('carts').insert({ tenant_id: shop.tenantId }).returning('*');
        const res = await shop.state(open.id);

        expect(res.statusCode).to.equal(409);
        expect(res.result.data.code).to.equal('not_paid');
    });

    it('asks Stripe what an order paid before this feature received, once, and keeps it', async () => {
        const older = await shop.paidCart({ paidTotal: null });
        stripe.reset();
        const fake = makeFakeStripeRefunds({ amountReceived: { [older.stripe_payment_intent_id]: 4687 } });
        setStripeRefundClient(fake);

        try {
            const res = await shop.state(older.id);
            expect(res.result.data.paid_total).to.equal(4687);
            expect((await ownerQuery('carts').where({ id: older.id }).first('paid_total')).paid_total).to.equal(4687);

            await shop.state(older.id);
            expect(fake.calls.filter((c) => c.method === 'amountReceived')).to.have.length(1);
        }
        finally {
            setStripeRefundClient(stripe);
        }
    });
});


describe('Refunds: full refund (US1)', () => {
    let shop;

    before({ timeout: 20000 }, async () => {
        shop = await makeShop('Full refund');
    });

    it('refunds everything paid through Stripe and marks the order refunded', async () => {
        const cart = await shop.paidCart();
        stripe.reset();

        const res = await shop.refund({ id: cart.id, kind: 'full', reason: 'Could not come in' });

        expect(res.statusCode).to.equal(200);
        expect(res.result.data).to.include({ kind: 'full', source: 'admin', amount: 4687, tax: 387, status: 'succeeded', reason: 'Could not come in', refundable: 0, restock_applied: false });
        expect(res.result.data.created_by_email).to.equal('owner@example.com');
        expect(res.result.data.items.map((i) => [i.title, i.qty])).to.have.length(2);
        expect(res.result.data.items.map((i) => [i.title, i.qty])).to.include([['Margherita', 2], ['Lemonade', 1]]);

        const [call] = stripe.calls.filter((c) => c.method === 'createRefund');
        expect(call).to.include({ paymentIntent: cart.stripe_payment_intent_id, amount: 4687, idempotencyKey: res.result.data.id });
        expect(call.metadata).to.include({ refund_id: res.result.data.id, cart_id: cart.id, tenant_id: shop.tenantId, kind: 'full' });

        const saved = await ownerQuery('carts').where({ id: cart.id }).first('refunded_total', 'refund_state');
        expect(saved).to.equal({ refunded_total: 4687, refund_state: 'full' });
    });

    it('refuses to refund a fully refunded order again', async () => {
        const cart = await shop.paidCart();
        await shop.refund({ id: cart.id, kind: 'full' });

        const again = await shop.refund({ id: cart.id, kind: 'full' });
        expect(again.statusCode).to.equal(409);
        expect(again.result.data.code).to.equal('nothing_refundable');
    });

    it('refunds once when the same request is sent twice', async () => {
        const cart = await shop.paidCart();
        const requestId = crypto.randomUUID();
        stripe.reset();

        const first = await shop.refund({ id: cart.id, kind: 'full', request_id: requestId });
        const second = await shop.refund({ id: cart.id, kind: 'full', request_id: requestId });

        expect(second.statusCode).to.equal(200);
        expect(second.result.data.id).to.equal(first.result.data.id);
        expect(stripe.calls.filter((c) => c.method === 'createRefund')).to.have.length(1);
        expect(await ownerQuery('refunds').where({ cart_id: cart.id }).count('* as n').first()).to.equal({ n: '1' });
    });

    it('records nothing and changes nothing when Stripe refuses', async () => {
        const cart = await shop.paidCart();
        stripe.failNextRefund();

        const res = await shop.refund({ id: cart.id, kind: 'full', restock: true });

        expect(res.statusCode).to.equal(409);
        expect(res.result.data.code).to.equal('stripe_refund_failed');
        expect(await ownerQuery('refunds').where({ cart_id: cart.id }).count('* as n').first()).to.equal({ n: '0' });
        expect(await ownerQuery('carts').where({ id: cart.id }).first('refunded_total', 'refund_state')).to.equal({ refunded_total: 0, refund_state: null });
    });

    it('never refunds more than was paid, even with 10 refunds at once (SC-003)', { timeout: 30000 }, async () => {
        const cart = await shop.paidCart();
        stripe.reset();

        const results = await Promise.all(Array.from({ length: 10 }, () => shop.refund({ id: cart.id, kind: 'full' })));

        expect(results.filter((r) => r.statusCode === 200)).to.have.length(1);
        expect(results.filter((r) => r.statusCode === 409)).to.have.length(9);
        expect(stripe.calls.filter((c) => c.method === 'createRefund')).to.have.length(1);
        expect((await ownerQuery('carts').where({ id: cart.id }).first('refunded_total')).refunded_total).to.equal(4687);
    });
});


describe('Refunds: returning pizzas to stock (US1)', () => {
    let shop;

    before({ timeout: 20000 }, async () => {
        shop = await makeShop('Restock refund');
    });

    it('puts the order\'s pizzas back on sale while the service is running, and never the drink', async () => {
        const service = await shop.addService({ inventory: 10 });
        const cart = await shop.paidCart({ service, items: [[shop.pizza, 2], [shop.drink, 1]] });
        const before = await shop.remaining();
        const activityBefore = await ownerQuery('tenant_service_activity').where({ tenant_id: shop.tenantId }).first('updated_at');

        const res = await shop.refund({ id: cart.id, kind: 'full', restock: true });

        expect(res.result.data).to.include({ restock_applied: true, restocked: true });
        expect(await shop.remaining()).to.equal(before + 2);
        expect((await ownerQuery('cart_items').where({ id: lineOf(cart, shop.pizza).id }).first('restocked_qty')).restocked_qty).to.equal(2);
        expect((await ownerQuery('cart_items').where({ id: lineOf(cart, shop.drink).id }).first('restocked_qty')).restocked_qty).to.equal(0);

        const activityAfter = await ownerQuery('tenant_service_activity').where({ tenant_id: shop.tenantId }).first('updated_at');
        expect(activityAfter).to.exist();
        expect(!activityBefore || activityAfter.updated_at > activityBefore.updated_at).to.be.true();
    });

    it('does not return stock once the service has ended, and says so', async () => {
        const ended = await shop.addService({ startAt: new Date(Date.now() - 5 * HOUR), durationMs: 3 * HOUR });
        const cart = await shop.paidCart({ service: ended });

        const state = await shop.state(cart.id);
        expect(state.result.data).to.include({ service_running: false, can_restock: false });

        const res = await shop.refund({ id: cart.id, kind: 'full', restock: true });
        expect(res.result.data).to.include({ restock_applied: false, restocked: false });
        expect((await ownerQuery('cart_items').where({ id: lineOf(cart, shop.pizza).id }).first('restocked_qty')).restocked_qty).to.equal(0);
    });
});


describe('Refunds: kitchen board and customer email (US1)', () => {
    let shop;
    let stationBearer;

    before({ timeout: 20000 }, async () => {
        shop = await makeShop('Refund effects');
        const station = await server.inject({ method: 'POST', url: '/api/v1/kitchen/stations', auth: adminAuth(shop.tenantId), payload: { name: 'Pass', pin: '4321' } });
        const login = await server.inject({ method: 'POST', url: '/api/v1/kitchen/session', payload: { station_code: station.result.data.station_code, pin: '4321' } });
        stationBearer = { Authorization: `Bearer ${login.result.data.station_session_token}` };
    });

    const ticketIds = async () => (await server.inject({ method: 'GET', url: '/api/v1/kitchen/tickets', headers: stationBearer })).result.data.map((t) => t.id);

    it('takes a fully refunded order off the kitchen board, but not a partly refunded one', async () => {
        const full = await shop.paidCart();
        const partial = await shop.paidCart();
        expect(await ticketIds()).to.include([full.id, partial.id]);

        await shop.refund({ id: full.id, kind: 'full' });
        await shop.refund({ id: partial.id, kind: 'items', items: [{ cart_item_id: lineOf(partial, shop.drink).id, qty: 1 }] });

        const ids = await ticketIds();
        expect(ids).to.not.include(full.id);
        expect(ids).to.include(partial.id);
    });

    it('emails the customer after the refund, with the pickup code, amount and items', async () => {
        const cart = await shop.paidCart();
        emails.length = 0;

        const res = await shop.refund({ id: cart.id, kind: 'full' });

        expect(await emailStatus(res.result.data.id)).to.equal('sent');
        const email = emails.find((e) => e.refundId === res.result.data.id);
        expect(email).to.include({ billingEmail: 'jane@example.com', pickupCode: cart.pickup_code, amount: 4687, isFull: true });
        expect(email.items).to.have.length(2);
        expect(email.items).to.include([{ name: 'Margherita', quantity: 2 }, { name: 'Lemonade', quantity: 1 }]);
    });

    it('skips the email when the customer gave none, and keeps the refund when sending fails', async () => {
        const anonymous = await shop.paidCart({ email: null });
        const skipped = await shop.refund({ id: anonymous.id, kind: 'full' });
        expect(await emailStatus(skipped.result.data.id)).to.equal('skipped');

        const cart = await shop.paidCart();
        emailFails = true;

        try {
            const res = await shop.refund({ id: cart.id, kind: 'full' });
            expect(res.statusCode).to.equal(200);
            expect(await emailStatus(res.result.data.id)).to.equal('failed');
            expect((await ownerQuery('refunds').where({ id: res.result.data.id }).first('status')).status).to.equal('succeeded');
        }
        finally {
            emailFails = false;
        }
    });
});


describe('Refunds: by item (US2)', () => {
    let shop;

    before({ timeout: 20000 }, async () => {
        shop = await makeShop('Item refund');
    });

    it('prices one pizza at its charged price plus its share of the tax, and charges exactly that', async () => {
        const cart = await shop.paidCart();   // 2 × $20 + $3, $3.87 tax, $46.87 paid
        const items = [{ cart_item_id: lineOf(cart, shop.pizza).id, qty: 1 }];

        const preview = await shop.preview({ id: cart.id, kind: 'items', items });
        expect(preview.result.data).to.equal({ amount: 2180, tax: 180, pre_tax: 2000, refundable_after: 2507, restockable_pizzas: 0 });

        stripe.reset();
        const res = await shop.refund({ id: cart.id, kind: 'items', items });
        expect(res.result.data).to.include({ kind: 'items', amount: 2180, tax: 180, refundable: 2507 });
        expect(stripe.calls.find((c) => c.method === 'createRefund').amount).to.equal(2180);
        expect((await ownerQuery('carts').where({ id: cart.id }).first('refund_state')).refund_state).to.equal('partial');
    });

    it('never refunds the same units twice', async () => {
        const cart = await shop.paidCart();
        const drink = lineOf(cart, shop.drink).id;
        await shop.refund({ id: cart.id, kind: 'items', items: [{ cart_item_id: drink, qty: 1 }] });

        const again = await shop.refund({ id: cart.id, kind: 'items', items: [{ cart_item_id: drink, qty: 1 }] });
        expect(again.statusCode).to.equal(400);
        expect(again.result.data.code).to.equal('invalid_refund');

        const state = (await shop.state(cart.id)).result.data;
        expect(state.items.find((i) => i.cart_item_id === drink)).to.include({ refunded_qty: 1, refundable_qty: 0 });
    });

    it('adds up to exactly what was paid when every item is refunded one by one', async () => {
        const cart = await shop.paidCart();
        const pizza = lineOf(cart, shop.pizza).id;
        const drink = lineOf(cart, shop.drink).id;

        for (const [id, qty] of [[pizza, 1], [drink, 1], [pizza, 1]]) {
            const res = await shop.refund({ id: cart.id, kind: 'items', items: [{ cart_item_id: id, qty }] });
            expect(res.statusCode).to.equal(200);
        }

        const saved = await ownerQuery('carts').where({ id: cart.id }).first('refunded_total', 'refund_state');
        expect(saved).to.equal({ refunded_total: cart.total, refund_state: 'full' });
    });

    it('returns only the refunded pizzas to stock, and a drink never', async () => {
        const service = await shop.addService({ inventory: 10 });
        const cart = await shop.paidCart({ service, items: [[shop.pizza, 2], [shop.drink, 1]] });
        const before = await shop.remaining();

        const res = await shop.refund({
            id: cart.id, kind: 'items', restock: true,
            items: [{ cart_item_id: lineOf(cart, shop.pizza).id, qty: 1 }, { cart_item_id: lineOf(cart, shop.drink).id, qty: 1 }]
        });

        expect(res.result.data.restock_applied).to.be.true();
        expect(await shop.remaining()).to.equal(before + 1);
        expect((await ownerQuery('cart_items').where({ id: lineOf(cart, shop.pizza).id }).first('restocked_qty')).restocked_qty).to.equal(1);
        expect((await ownerQuery('cart_items').where({ id: lineOf(cart, shop.drink).id }).first('restocked_qty')).restocked_qty).to.equal(0);
    });

    it('refuses items worth more than is left after a custom refund', async () => {
        const cart = await shop.paidCart();
        await shop.refund({ id: cart.id, kind: 'custom', amount: 4000, reason: 'Goodwill' });

        const res = await shop.refund({ id: cart.id, kind: 'items', items: [{ cart_item_id: lineOf(cart, shop.pizza).id, qty: 1 }] });
        expect(res.statusCode).to.equal(409);
        expect(res.result.data.code).to.equal('exceeds_refundable');
    });

    it('rejects an item from another order', async () => {
        const cart = await shop.paidCart();
        const otherCart = await shop.paidCart();

        const res = await shop.refund({ id: cart.id, kind: 'items', items: [{ cart_item_id: lineOf(otherCart, shop.pizza).id, qty: 1 }] });
        expect(res.statusCode).to.equal(400);
        expect(res.result.data.code).to.equal('invalid_refund');
    });
});


describe('Refunds: custom amount (US3)', () => {
    let shop;

    before({ timeout: 20000 }, async () => {
        shop = await makeShop('Custom refund');
    });

    it('refunds exactly the amount typed, splits out its tax share, and never touches stock', async () => {
        const service = await shop.addService({ inventory: 10 });
        const cart = await shop.paidCart({ service });
        const before = await shop.remaining();

        const res = await shop.refund({ id: cart.id, kind: 'custom', amount: 500, reason: 'Late', restock: true });

        expect(res.result.data).to.include({ kind: 'custom', amount: 500, tax: 41, reason: 'Late', restocked: false, restock_applied: false });
        expect(res.result.data.items).to.equal([]);
        expect(await shop.remaining()).to.equal(before);
    });

    it('needs a reason, and an amount above zero and within what is left', async () => {
        const cart = await shop.paidCart();

        const noReason = await shop.refund({ id: cart.id, kind: 'custom', amount: 500 });
        const zero = await shop.refund({ id: cart.id, kind: 'custom', amount: 0, reason: 'x' });
        const tooMuch = await shop.refund({ id: cart.id, kind: 'custom', amount: cart.total + 1, reason: 'x' });

        expect(noReason.statusCode).to.equal(400);
        expect(zero.statusCode).to.equal(400);
        expect(tooMuch.statusCode).to.equal(409);
        expect(tooMuch.result.data.code).to.equal('exceeds_refundable');
    });
});


describe('Refunds: the order list and the generic cart routes (US5)', () => {
    let shop;

    before({ timeout: 20000 }, async () => {
        shop = await makeShop('Refund list');
    });

    it('lists each order\'s refund state', async () => {
        const cart = await shop.paidCart();
        await shop.refund({ id: cart.id, kind: 'custom', amount: 100, reason: 'Sorry' });

        const res = await server.inject({ method: 'GET', url: '/api/v1/carts', auth: adminAuth(shop.tenantId) });
        const row = res.result.data.find((c) => c.id === cart.id);

        expect(row).to.include({ refund_state: 'partial', refunded_total: 100, paid_total: cart.total });
    });

    it('never lets the generic cart update set refund fields', async () => {
        const cart = await shop.paidCart();
        const res = await server.inject({ method: 'PUT', url: '/api/v1/cart', auth: adminAuth(shop.tenantId), payload: { id: cart.id, refund_state: 'full', refunded_total: 1 } });

        expect(res.statusCode).to.equal(400);
        expect(await ownerQuery('carts').where({ id: cart.id }).first('refund_state', 'refunded_total')).to.equal({ refund_state: null, refunded_total: 0 });
    });
});
