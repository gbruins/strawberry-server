import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import { init } from '../../../index.js';
import { addProductType, createTestTenant, deleteTestTenant, ownerQuery } from '../../../utils/testHelpers.js';
import { AFTER_OPEN_BUCKETS } from '../DashboardReport.js';

export const lab = Lab.script();
const { describe, it, before, after } = lab;

// GET /reports/dashboard (selloutPizza/specs/007-admin-dashboard). Each describe block builds
// its own shop with hand-countable carts, so every expected number below can be checked by eye.

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

let server;
const shops = [];

const adminAuth = (tenantId) => ({ strategy: 'adminBearer', credentials: { tenant_id: tenantId, role: 'owner', is_platform_staff: false } });
const storeHeader = (apiKey) => ({ Authorization: `Basic ${Buffer.from(`store:${apiKey}`).toString('base64')}` });

/**
 * A fresh shop with a pizza ("Margherita", $20.00) and a drink ("Lemonade", $3.00), plus
 * helpers to add services and carts to it. Cleaned up in the file's `after`.
 */
async function makeShop(name = 'Dashboard report test') {
    const tenant = await createTestTenant({ name: `${name} ${Date.now()}`, withApiKey: true, product: { title: 'Margherita', base_price: 2000 } });
    shops.push(tenant.tenantId);

    const pizza = tenant.product;
    const [drink] = await ownerQuery('products').insert({
        tenant_id: tenant.tenantId,
        title: 'Lemonade',
        published: true,
        base_price: 300,
        product_type: await addProductType(tenant.tenantId)
    }).returning('*');

    async function addProduct(fields) {
        const [row] = await ownerQuery('products')
            .insert({ tenant_id: tenant.tenantId, published: true, product_type: tenant.pizzaType, ...fields })
            .returning('*');
        return row;
    }

    async function addService({ startAt, durationMs = 3 * HOUR, inventory = 10 }) {
        const [service] = await ownerQuery('service').insert({
            tenant_id: tenant.tenantId,
            start_at: startAt,
            end_at: new Date(startAt.getTime() + durationMs),
            inventory_count: inventory,
            max_per_order: 10
        }).returning('*');
        return service;
    }

    /**
     * `items`: [product, qty] pairs, or [product, qty, snapshotOverrides].
     * `paidAt` null leaves the cart unpaid.
     */
    async function addCart({
        service = null, items = [], paidAt = null, createdAt, checkoutStartedAt = null,
        email = null, tax = 0, deleted = false, pickupCode = null, holdUntil = null
    }) {
        const [cart] = await ownerQuery('carts').insert({
            tenant_id: tenant.tenantId,
            service_id: service?.id ?? null,
            created_at: createdAt ?? paidAt ?? new Date(),
            closed_at: paidAt,
            checkout_started_at: checkoutStartedAt ?? paidAt,
            checkout_expires_at: holdUntil,
            billing_email: email,
            sales_tax: tax,
            pickup_code: pickupCode,
            deleted_at: deleted ? new Date() : null
        }).returning('*');

        if(items.length) {
            await ownerQuery('cart_items').insert(items.map(([product, qty, snapshot = {}]) => ({
                tenant_id: tenant.tenantId,
                cart_id: cart.id,
                qty,
                product: { id: product.id, title: product.title, base_price: product.base_price, ...snapshot }
            })));
        }

        return cart;
    }

    async function report(range = '30d') {
        const res = await server.inject({ method: 'GET', url: `/api/v1/reports/dashboard?range=${range}`, auth: adminAuth(tenant.tenantId) });
        expect(res.statusCode).to.equal(200);
        return res.result.data;
    }

    return { ...tenant, pizza, drink, addProduct, addService, addCart, report };
}

before({ timeout: 20000 }, async () => {
    server = await init();
});

after({ timeout: 30000 }, async () => {
    for(const tenantId of shops) {
        await deleteTestTenant(tenantId);
    }
});


describe('GET /reports/dashboard: access and shape', () => {
    let shop;
    let other;

    before({ timeout: 20000 }, async () => {
        shop = await makeShop('Report access');
        other = await makeShop('Report other shop');
        await other.addCart({ items: [[other.pizza, 2]], paidAt: new Date(Date.now() - DAY), email: 'b@x.com' });
    });

    it('rejects a request with no admin session', async () => {
        const res = await server.inject({ method: 'GET', url: '/api/v1/reports/dashboard' });
        expect(res.statusCode).to.equal(401);
    });

    it('rejects the storefront API key', async () => {
        const res = await server.inject({ method: 'GET', url: '/api/v1/reports/dashboard', headers: storeHeader(shop.apiKey) });
        expect(res.statusCode).to.equal(401);
    });

    it('rejects an unknown range', async () => {
        const res = await server.inject({ method: 'GET', url: '/api/v1/reports/dashboard?range=7d', auth: adminAuth(shop.tenantId) });
        expect(res.statusCode).to.equal(400);
    });

    it('returns a complete, all-zero report for a shop with no orders', async () => {
        const data = await shop.report();

        expect(data.range.key).to.equal('30d');
        expect(new Date(data.range.from) < new Date(data.range.to)).to.be.true();
        expect(data.range.previous.to).to.equal(data.range.from);
        expect(data.timezone).to.equal('America/Los_Angeles');
        expect(data.kpis.current).to.equal({ revenue: 0, gross_revenue: 0, sales_tax: 0, refunds: 0, refund_count: 0, fully_refunded_orders: 0, refunded_orders: 0, refund_rate: null, revenue_refunded_share: null, orders: 0, average_order_value: null, pizzas_sold: 0, pizzas_offered: 0, sell_through: null });
        expect(data.kpis.previous.orders).to.equal(0);
        expect(data.services).to.equal([]);
        expect(data.top_products).to.equal([]);
        expect(data.funnel).to.include({ with_items: 0, started_checkout: 0, paid: 0 });
        expect(data.customers).to.equal({ customers: 0, returning_customers: 0, orders_with_email: 0, orders_from_returning: 0, anonymous_orders: 0 });
        expect(data.timing.after_open.map((b) => b.bucket)).to.equal(AFTER_OPEN_BUCKETS);
        expect(data.timing.hour_of_day).to.have.length(24);
        expect(data.recent_orders).to.equal([]);
    });

    it('defaults to 30 days, and "all" has no previous period', async () => {
        const data = await shop.report('all');
        expect(data.range.key).to.equal('all');
        expect(data.range.previous).to.be.null();
        expect(data.kpis.previous).to.be.null();
    });

    // `tenants` has no RLS: the report must read its own shop's row, not just the first one
    it('uses the signed-in shop\'s own time zone and recording date', async () => {
        await ownerQuery('tenants').where({ id: other.tenantId }).update({ timezone: 'America/New_York', checkout_tracking_since: new Date('2026-01-02T03:04:05Z') });

        const mine = await shop.report();
        const theirs = await other.report();

        expect(mine.timezone).to.equal('America/Los_Angeles');
        expect(theirs.timezone).to.equal('America/New_York');
        expect(theirs.funnel.tracking_since).to.equal('2026-01-02T03:04:05.000Z');
        expect(mine.funnel.tracking_since).to.not.equal(theirs.funnel.tracking_since);
    });

    it('never shows another shop\'s orders', async () => {
        const mine = await shop.report('all');
        const theirs = await other.report('all');

        expect(mine.kpis.current.orders).to.equal(0);
        expect(theirs.kpis.current.orders).to.equal(1);
    });
});



// US1 (FR-001–005, FR-008, FR-010). Margherita is a $20.00 pizza; Lemonade a $3.00 drink.
describe('GET /reports/dashboard: headline figures (US1)', () => {
    let shop;

    before({ timeout: 30000 }, async () => {
        shop = await makeShop('Report KPIs');
        const { pizza, drink } = shop;
        const now = Date.now();

        const tonight = await shop.addService({ startAt: new Date(now - 3 * DAY), inventory: 10 });
        const sidesOnly = await shop.addService({ startAt: new Date(now - 5 * DAY), inventory: 0 });
        const lastMonth = await shop.addService({ startAt: new Date(now - 40 * DAY), inventory: 8 });
        const at = (service, minutes) => new Date(new Date(service.start_at).getTime() + minutes * MIN);

        // Counted: 5 paid orders this period
        await shop.addCart({ service: tonight, items: [[pizza, 2], [drink, 1]], paidAt: at(tonight, 10), tax: 210 });   // 4300
        await shop.addCart({ service: tonight, items: [[pizza, 3]], paidAt: at(tonight, 20), tax: 540 });               // 6000
        await shop.addCart({ service: sidesOnly, items: [[drink, 2]], paidAt: at(sidesOnly, 5), tax: 54 });             //  600
        await shop.addCart({ items: [[pizza, 1]], paidAt: new Date(now - 2 * DAY), tax: 180 });                         // 2000, no service
        const withDeletedItem = await shop.addCart({ service: tonight, items: [[pizza, 1], [drink, 4]], paidAt: at(tonight, 30), tax: 180 }); // 2000
        await ownerQuery('cart_items').where({ cart_id: withDeletedItem.id, qty: 4 }).update({ deleted_at: new Date() });

        // Not counted: an unpaid hold and a deleted paid cart
        await shop.addCart({ service: tonight, items: [[pizza, 4]], holdUntil: new Date(now + 20 * MIN), checkoutStartedAt: new Date(now - MIN) });
        await shop.addCart({ service: tonight, items: [[pizza, 5]], paidAt: at(tonight, 40), deleted: true });

        // The previous 30 days, and one order older than both periods
        await shop.addCart({ service: lastMonth, items: [[pizza, 2]], paidAt: at(lastMonth, 5), tax: 360 });            // 4000
        await shop.addCart({ items: [[pizza, 1]], paidAt: new Date(now - 80 * DAY) });
    });

    it('adds up pre-tax revenue, tax, orders and pizzas for the last 30 days', async () => {
        const { kpis } = await shop.report();

        expect(kpis.current).to.equal({
            revenue: 14900,          // 4300 + 6000 + 600 + 2000 + 2000; tax never included
            sales_tax: 1164,         // shown separately
            gross_revenue: 14900,
            refunds: 0,
            refund_count: 0,
            fully_refunded_orders: 0,
            refunded_orders: 0,
            refund_rate: 0,
            revenue_refunded_share: 0,
            orders: 5,
            average_order_value: 2980,
            pizzas_sold: 7,          // 2 + 3 + 1 + 1; drinks, the hold and the deleted cart excluded
            pizzas_offered: 10,      // the sides-only night offers no pizzas
            sell_through: 0.6        // tonight's 6 paid pizzas of 10; the no-service order isn't a night's
        });
    });

    it('compares with the previous 30 days', async () => {
        const { kpis } = await shop.report();

        expect(kpis.previous).to.equal({
            revenue: 4000, gross_revenue: 4000, sales_tax: 360, refunds: 0, refund_count: 0, fully_refunded_orders: 0, refunded_orders: 0, refund_rate: 0, revenue_refunded_share: 0, orders: 1, average_order_value: 4000,
            pizzas_sold: 2, pizzas_offered: 8, sell_through: 0.25
        });
    });

    it('covers everything for "all", with no comparison', async () => {
        const { kpis } = await shop.report('all');

        expect(kpis.current.orders).to.equal(7);
        expect(kpis.current.revenue).to.equal(14900 + 4000 + 2000);
        expect(kpis.previous).to.be.null();
    });
});


// US1 (FR-011): one entry per service that started in the range
describe('GET /reports/dashboard: per-service revenue (US1)', () => {
    let shop;
    let services;

    before({ timeout: 30000 }, async () => {
        shop = await makeShop('Report services');
        const { pizza } = shop;
        const now = Date.now();
        const { range } = await shop.report();

        const ended = await shop.addService({ startAt: new Date(now - 4 * DAY), inventory: 10 });
        const quiet = await shop.addService({ startAt: new Date(now - 6 * DAY), inventory: 10 });
        const live = await shop.addService({ startAt: new Date(now - 30 * MIN), durationMs: 3 * HOUR, inventory: 10 });
        // Later today, but always before the range ends at local midnight
        const upcoming = await shop.addService({ startAt: new Date(Math.min(now + 30 * MIN, new Date(range.to).getTime() - MIN)), durationMs: MIN / 2, inventory: 10 });
        await shop.addService({ startAt: new Date(now - 45 * DAY), inventory: 10 });

        await shop.addCart({ service: ended, items: [[pizza, 2]], paidAt: new Date(new Date(ended.start_at).getTime() + 15 * MIN) });
        await shop.addCart({ service: live, items: [[pizza, 1]], paidAt: new Date(now - 10 * MIN) });
        await shop.addCart({ items: [[pizza, 1]], paidAt: new Date(now - DAY) });

        services = { ended, quiet, live, upcoming };
    });

    it('lists the services that started in the range, in date order, with their revenue and orders', async () => {
        const data = await shop.report();
        const rows = data.services;

        expect(rows.map((r) => r.service_id)).to.equal([services.quiet.id, services.ended.id, services.live.id, services.upcoming.id]);
        expect(rows[1]).to.include({ status: 'ended', revenue: 4000, orders: 1 });
        expect(rows[0]).to.include({ status: 'ended', revenue: 0, orders: 0 });
        expect(rows[2]).to.include({ status: 'in_progress', revenue: 2000, orders: 1 });
        expect(rows[3]).to.include({ status: 'upcoming', revenue: 0, orders: 0 });
        expect(rows[1].start_at).to.equal(new Date(services.ended.start_at).toISOString());
        expect(Object.keys(rows[0])).to.include(['pizzas_sold', 'pizzas_offered', 'sell_through', 'sold_out_after_seconds']);
    });

    it('counts an order with no service in the headline figures only', async () => {
        const data = await shop.report();

        expect(data.kpis.current.orders).to.equal(3);
        expect(data.services.reduce((sum, r) => sum + r.orders, 0)).to.equal(2);
    });
});


// US2 (FR-005, FR-006, FR-012): pizzas sold against pizzas offered, and when a night sold out
describe('GET /reports/dashboard: sell-through (US2)', () => {
    let shop;
    let nights;

    before({ timeout: 30000 }, async () => {
        shop = await makeShop('Report sell-through');
        const { pizza, drink } = shop;
        const now = Date.now();
        const after = (service, minutes) => new Date(new Date(service.start_at).getTime() + minutes * MIN);

        const exact = await shop.addService({ startAt: new Date(now - 8 * DAY), inventory: 4 });
        const overfilled = await shop.addService({ startAt: new Date(now - 7 * DAY), inventory: 3 });
        const partial = await shop.addService({ startAt: new Date(now - 6 * DAY), inventory: 10 });
        const sidesOnly = await shop.addService({ startAt: new Date(now - 5 * DAY), inventory: 0 });
        const held = await shop.addService({ startAt: new Date(now - 4 * DAY), inventory: 2 });

        await shop.addCart({ service: exact, items: [[pizza, 2]], paidAt: after(exact, 5) });
        await shop.addCart({ service: exact, items: [[pizza, 2], [drink, 3]], paidAt: after(exact, 12) });
        await shop.addCart({ service: overfilled, items: [[pizza, 2]], paidAt: after(overfilled, 4) });
        await shop.addCart({ service: overfilled, items: [[pizza, 2]], paidAt: after(overfilled, 9) });
        await shop.addCart({ service: partial, items: [[pizza, 3]], paidAt: after(partial, 30) });
        await shop.addCart({ service: sidesOnly, items: [[drink, 2]], paidAt: after(sidesOnly, 3) });
        await shop.addCart({ service: held, items: [[pizza, 1]], paidAt: after(held, 2) });
        await shop.addCart({ service: held, items: [[pizza, 1]], holdUntil: new Date(now + 20 * MIN), checkoutStartedAt: after(held, 3) });

        nights = { exact, overfilled, partial, sidesOnly, held };
    });

    const rowFor = (data, service) => data.services.find((r) => r.service_id === service.id);

    it('shows pizzas sold against pizzas offered for each night', async () => {
        const data = await shop.report();

        expect(rowFor(data, nights.exact)).to.include({ pizzas_sold: 4, pizzas_offered: 4, sell_through: 1 });
        expect(rowFor(data, nights.partial)).to.include({ pizzas_sold: 3, pizzas_offered: 10, sell_through: 0.3 });
        expect(rowFor(data, nights.held)).to.include({ pizzas_sold: 1, pizzas_offered: 2, sell_through: 0.5 });
    });

    it('gives the time to sell out only for nights that sold out', async () => {
        const data = await shop.report();

        expect(rowFor(data, nights.exact).sold_out_after_seconds).to.equal(12 * 60);
        expect(rowFor(data, nights.overfilled).sold_out_after_seconds).to.equal(9 * 60);
        expect(rowFor(data, nights.partial).sold_out_after_seconds).to.be.null();
        // A held pizza can still be released, so it never completes a sell-out
        expect(rowFor(data, nights.held).sold_out_after_seconds).to.be.null();
    });

    it('has no sell-through for a night that offered no pizzas', async () => {
        const row = rowFor(await shop.report(), nights.sidesOnly);

        expect(row).to.include({ pizzas_offered: 0, sell_through: null, sold_out_after_seconds: null });
    });

    it('matches the storefront\'s "Fastest sellouts" time for every sold-out night (SC-006)', async () => {
        const data = await shop.report();
        const res = await server.inject({ method: 'GET', url: '/api/v1/services/sellouts', headers: storeHeader(shop.apiKey) });
        const sellouts = res.result.data;

        expect(sellouts.length).to.equal(2);

        for(const entry of sellouts) {
            const row = data.services.find((r) => r.service_id === entry.service_id);
            expect(row.sold_out_after_seconds).to.equal(entry.sold_out_after_seconds);
        }
    });
});


// US2 (FR-013): the best sellers, pizza vs other, by stable product identity
describe('GET /reports/dashboard: top products (US2)', () => {
    let shop;
    let pepperoni;
    let ghost;

    before({ timeout: 30000 }, async () => {
        shop = await makeShop('Report top products');
        const { pizza, drink } = shop;
        const now = Date.now();

        pepperoni = await shop.addProduct({ title: 'Pepperoni', base_price: 2200 });
        ghost = await shop.addProduct({ title: 'Ghost Pie', base_price: 100 });

        await shop.addCart({ items: [[pizza, 5], [pepperoni, 2], [drink, 7]], paidAt: new Date(now - 2 * DAY) });
        await shop.addCart({ items: [[pepperoni, 3], [ghost, 1]], paidAt: new Date(now - DAY) });
        // Not paid: never a best seller
        await shop.addCart({ items: [[ghost, 40]], createdAt: new Date(now - DAY) });

        // Renamed after it sold, and a product deleted after it sold
        await ownerQuery('products').where({ id: pepperoni.id }).update({ title: 'Pepperoni Classic' });
        await ownerQuery('products').where({ id: ghost.id }).del();
    });

    it('ranks by quantity, then revenue, with pre-tax revenue and pizza vs other', async () => {
        const { top_products: rows } = await shop.report();

        expect(rows.map((r) => [r.title, r.class, r.qty, r.revenue])).to.equal([
            ['Lemonade', 'other', 7, 2100],
            ['Pepperoni Classic', 'pizza', 5, 11000],   // ties with Margherita on qty; more revenue
            ['Margherita', 'pizza', 5, 10000],
            ['Ghost Pie', 'other', 1, 100]              // product deleted: no type left, snapshot title
        ]);
        expect(rows[1].product_id).to.equal(pepperoni.id);
    });

    it('lists at most 10 products', async () => {
        const busy = await makeShop('Report top ten');
        const products = [];

        for(let i = 1; i <= 12; i++) {
            products.push([await busy.addProduct({ title: `Pie ${i}`, base_price: 1000 }), i]);
        }

        await busy.addCart({ items: products, paidAt: new Date(Date.now() - DAY) });
        const { top_products: rows } = await busy.report();

        expect(rows).to.have.length(10);
        expect(rows[0].title).to.equal('Pie 12');
    });
});


// US3 (FR-014, FR-015): carts with items → started checkout → paid
describe('GET /reports/dashboard: checkout funnel (US3)', () => {
    let shop;
    let trackingSince;

    before({ timeout: 30000 }, async () => {
        shop = await makeShop('Report funnel');
        const { pizza } = shop;
        const now = Date.now();
        trackingSince = new Date(now - 10 * DAY);
        await ownerQuery('tenants').where({ id: shop.tenantId }).update({ checkout_tracking_since: trackingSince });

        const created = new Date(now - 5 * DAY);
        const at = (minutes) => new Date(created.getTime() + minutes * MIN);

        await shop.addCart({ createdAt: created });                                                                     // no items
        await shop.addCart({ items: [[pizza, 1]], createdAt: created });                                                // browsed
        await shop.addCart({ items: [[pizza, 2]], createdAt: created });                                                // browsed
        await shop.addCart({ items: [[pizza, 1]], createdAt: created, checkoutStartedAt: at(3) });                      // left at checkout
        await shop.addCart({ items: [[pizza, 1]], createdAt: created, checkoutStartedAt: at(2), paidAt: at(9) });       // cancelled once, then paid
        await shop.addCart({ items: [[pizza, 1]], createdAt: created, checkoutStartedAt: at(2), deleted: true });       // deleted
        await shop.addCart({ items: [[pizza, 1]], createdAt: new Date(now - 12 * DAY), checkoutStartedAt: new Date(now - 12 * DAY) }); // before recording
    });

    it('counts each step, each a subset of the one before', async () => {
        const { funnel } = await shop.report();

        expect(funnel).to.include({ with_items: 4, started_checkout: 2, paid: 1 });
    });

    it('counts only from when recording began, and says the range is partial', async () => {
        const { funnel } = await shop.report();

        expect(funnel.tracking_since).to.equal(trackingSince.toISOString());
        expect(funnel.counted_from).to.equal(trackingSince.toISOString());
        expect(funnel.partial).to.be.true();
    });

    it('is not partial when recording began before the range', async () => {
        const older = await makeShop('Report funnel full');
        await ownerQuery('tenants').where({ id: older.tenantId }).update({ checkout_tracking_since: new Date(Date.now() - 100 * DAY) });
        await older.addCart({ items: [[older.pizza, 1]], createdAt: new Date(Date.now() - 50 * DAY) });   // outside 30 days
        await older.addCart({ items: [[older.pizza, 1]], createdAt: new Date(Date.now() - 3 * DAY) });

        const { funnel, range } = await older.report();

        expect(funnel.partial).to.be.false();
        expect(funnel.counted_from).to.equal(range.from);
        expect(funnel.with_items).to.equal(1);
    });
});


// US4 (FR-016): returning customers by normalised billing email. Counts only.
describe('GET /reports/dashboard: customers (US4)', () => {
    let shop;

    before({ timeout: 30000 }, async () => {
        shop = await makeShop('Report customers');
        const { pizza } = shop;
        const now = Date.now();
        const order = (email, daysAgo) => shop.addCart({ items: [[pizza, 1]], paidAt: new Date(now - daysAgo * DAY), email });

        await order('ann@x.com', 45);       // Ann's first order is before the range...
        await order(' Ann@X.com ', 5);      // ...so this one, the same customer, is a returning order
        await order('bob@x.com', 9);        // Bob orders twice in the range
        await order('BOB@x.com', 3);
        await order('cy@x.com', 4);         // Cy orders once
        await order(null, 2);               // no email: anonymous
        await order('  ', 1);               // blank email: anonymous too
    });

    it('counts customers, returning customers and their orders', async () => {
        const { customers } = await shop.report();

        expect(customers).to.equal({
            customers: 3,               // ann, bob, cy
            returning_customers: 2,     // ann (ordered before the range), bob (second order in range)
            orders_with_email: 4,
            orders_from_returning: 2,   // ann's in-range order and bob's second
            anonymous_orders: 2
        });
    });

    it('never puts an email address in the report', async () => {
        const res = await server.inject({ method: 'GET', url: '/api/v1/reports/dashboard', auth: adminAuth(shop.tenantId) });
        expect(res.payload).to.not.include('@x.com');
    });
});


// US4 (FR-017): when paid orders arrive
describe('GET /reports/dashboard: order timing (US4)', () => {
    let shop;
    let service;

    before({ timeout: 30000 }, async () => {
        shop = await makeShop('Report timing');
        const { pizza } = shop;

        // Opens at 18:00 UTC four days ago, so every order below stays in the range
        const start = new Date(Date.now() - 4 * DAY);
        start.setUTCHours(18, 0, 0, 0);
        service = await shop.addService({ startAt: start, durationMs: 4 * HOUR, inventory: 50 });

        for(const minutes of [2, 7, 59, 61, 95, 130]) {
            await shop.addCart({ service, items: [[pizza, 1]], paidAt: new Date(start.getTime() + minutes * MIN) });
        }

        // No service: left out of "after opening", but still has an hour of day. 03:30 UTC two days
        // ago is the evening before in Los Angeles (19:30 PDT or 20:30... PST: 19:30)
        const late = new Date(Date.now() - 2 * DAY);
        late.setUTCHours(3, 30, 0, 0);
        await shop.addCart({ items: [[pizza, 1]], paidAt: late });
    });

    it('buckets orders by minutes after the service opened', async () => {
        const { timing } = await shop.report();
        const counts = Object.fromEntries(timing.after_open.map((b) => [b.bucket, b.orders]));

        expect(timing.after_open).to.have.length(15);
        expect(counts).to.include({ '0-5': 1, '5-10': 1, '55-60': 1, '60-90': 1, '90-120': 1, '120+': 1, '10-15': 0 });
        expect(timing.after_open.reduce((sum, b) => sum + b.orders, 0)).to.equal(6);
    });

    it('counts orders by hour of day in the shop\'s zone, not UTC', async () => {
        const { timing } = await shop.report();
        const byHour = Object.fromEntries(timing.hour_of_day.map((h) => [h.hour, h.orders]));

        expect(timing.hour_of_day).to.have.length(24);
        expect(timing.hour_of_day.reduce((sum, h) => sum + h.orders, 0)).to.equal(7);
        // 03:30 UTC is 19:30 PST (or 20:30 PDT): never hour 3
        expect(byHour[3]).to.equal(0);
        expect(byHour[19] + byHour[20]).to.be.at.least(1);
    });
});


// US5 (FR-018, FR-023): the latest paid orders, whatever the range, with no billing details
describe('GET /reports/dashboard: recent orders (US5)', () => {
    let shop;
    let orders;

    before({ timeout: 30000 }, async () => {
        shop = await makeShop('Report recent orders');
        const { pizza, drink } = shop;
        const now = Date.now();
        const paid = (daysAgo, items, code) => shop.addCart({ items, paidAt: new Date(now - daysAgo * DAY), pickupCode: code, email: `p${code}@x.com`, tax: 99 });

        orders = [
            await paid(60, [[pizza, 1]], 101),               // older than 30 days, still among the latest 5
            await paid(50, [[pizza, 1]], 102),
            await paid(40, [[pizza, 2], [drink, 1]], 103),
            await paid(3, [[pizza, 1]], 104),
            await paid(2, [[drink, 3]], 105),
            await paid(1, [[pizza, 1], [drink, 2]], 106)
        ];
        await shop.addCart({ items: [[pizza, 1]], createdAt: new Date(now - MIN) });                      // unpaid
        await shop.addCart({ items: [[pizza, 1]], paidAt: new Date(now - MIN), deleted: true });         // deleted
        await ownerQuery('cart_items').where({ cart_id: orders[5].id, qty: 2 }).update({ deleted_at: new Date() });
    });

    it('lists the 5 latest paid orders, newest first, with item count and pre-tax total', async () => {
        const { recent_orders: rows } = await shop.report();

        expect(rows.map((r) => r.pickup_code)).to.equal([106, 105, 104, 103, 102]);
        expect(rows[0]).to.equal({
            id: orders[5].id,
            pickup_code: 106,
            closed_at: new Date(orders[5].closed_at).toISOString(),
            item_count: 1,          // the deleted drink line doesn't count
            revenue: 2000
        });
        expect(rows[3]).to.include({ item_count: 3, revenue: 4300 });
    });

    it('has no billing fields anywhere in the report', async () => {
        const res = await server.inject({ method: 'GET', url: '/api/v1/reports/dashboard?range=all', auth: adminAuth(shop.tenantId) });
        const keys = [];
        const walk = (value) => {
            if(Array.isArray(value)) value.forEach(walk);
            else if(value && typeof value === 'object') Object.entries(value).forEach(([k, v]) => { keys.push(k); walk(v); });
        };
        walk(JSON.parse(res.payload));

        // orders_with_email is a count; what must never appear are fields holding the details themselves
        expect(keys.filter((k) => k.startsWith('billing') || k === 'email' || k.includes('phone') || k.includes('address'))).to.equal([]);
        expect(res.payload).to.not.include('@x.com');
    });
});


// specs/008-admin-refunds (FR-019, research R8): revenue and tax net of refunds made in the
// period, fully refunded orders counted, returned pizzas not counted as sold
describe('GET /reports/dashboard: refunds', () => {
    let shop;

    async function addRefund(cart, { amount, tax, status = 'succeeded', kind = 'custom', items = [], createdAt }) {
        const [refund] = await ownerQuery('refunds').insert({
            tenant_id: shop.tenantId, cart_id: cart.id, kind, source: 'admin', amount, tax, status, created_at: createdAt
        }).returning('*');

        if (items.length) {
            await ownerQuery('refund_items').insert(items.map(([cartItem, qty, lineAmount, lineTax]) => ({
                tenant_id: shop.tenantId, refund_id: refund.id, cart_item_id: cartItem.id, qty, amount: lineAmount, tax: lineTax
            })));
        }

        return refund;
    }

    const itemOf = async (cart, product) => ownerQuery('cart_items').where({ cart_id: cart.id }).whereRaw(`product->>'id' = ?`, [product.id]).first();

    before({ timeout: 30000 }, async () => {
        shop = await makeShop('Report refunds');
        const { pizza, drink } = shop;
        const now = Date.now();
        const service = await shop.addService({ startAt: new Date(now - 3 * DAY), inventory: 10 });
        const at = (minutes) => new Date(new Date(service.start_at).getTime() + minutes * MIN);
        const yesterday = new Date(now - DAY);

        // A: 2 pizzas + a drink ($43.00 + $3.87 tax). Refunded: 1 pizza returned to stock, and $5 goodwill
        const a = await shop.addCart({ service, items: [[pizza, 2], [drink, 1]], paidAt: at(10), tax: 387 });
        const aPizza = await itemOf(a, pizza);
        await ownerQuery('cart_items').where({ id: aPizza.id }).update({ restocked_qty: 1 });
        await addRefund(a, { kind: 'items', amount: 2180, tax: 180, items: [[aPizza, 1, 2000, 180]], createdAt: yesterday });
        await addRefund(a, { amount: 500, tax: 41, createdAt: yesterday });
        await addRefund(a, { amount: 999, tax: 80, status: 'failed', createdAt: yesterday });   // never counted
        await ownerQuery('carts').where({ id: a.id }).update({ refund_state: 'partial' });

        // B: 1 pizza ($20.00 + $1.80), fully refunded
        const b = await shop.addCart({ service, items: [[pizza, 1]], paidAt: at(20), tax: 180 });
        await addRefund(b, { kind: 'full', amount: 2180, tax: 180, items: [[await itemOf(b, pizza), 1, 2000, 180]], createdAt: yesterday });
        await ownerQuery('carts').where({ id: b.id }).update({ refund_state: 'full' });

        // C: last month ($20.00 + $1.80), $10.00 refunded last month
        const c = await shop.addCart({ items: [[pizza, 1]], paidAt: new Date(now - 40 * DAY), tax: 180 });
        await addRefund(c, { amount: 1000, tax: 83, createdAt: new Date(now - 40 * DAY) });
    });

    it('nets refunds made in the period out of revenue and sales tax, and counts fully refunded orders', async () => {
        const { kpis } = await shop.report();

        // Paid: $63.00 pre-tax, $5.67 tax. Refunded this period: $48.60, of which $4.01 tax
        expect(kpis.current).to.include({
            revenue: 6300 - (4860 - 401),
            sales_tax: 567 - 401,
            refunds: 4860,
            fully_refunded_orders: 1,
            orders: 2,                     // refunded orders were still paid
            average_order_value: 3150,     // what customers spent per order, before refunds
            pizzas_sold: 2                 // 3 sold, 1 returned to stock
        });
        expect(kpis.current.sell_through).to.equal(0.2);

        expect(kpis.previous).to.include({ revenue: 2000 - (1000 - 83), sales_tax: 180 - 83, refunds: 1000, fully_refunded_orders: 0 });
    });

    // Refunds card and refund rate (owner request after spec 008)
    it('counts refunds, and the share of orders and of revenue refunded', async () => {
        const { kpis } = await shop.report();

        expect(kpis.current).to.include({
            gross_revenue: 6300,           // pre-tax paid this period, before refunds
            refund_count: 3,               // the failed refund doesn't count
            refunded_orders: 2,            // both orders paid this period had a refund
            refund_rate: 1
        });
        expect(kpis.current.revenue_refunded_share).to.equal((4860 - 401) / 6300);

        expect(kpis.previous).to.include({ gross_revenue: 2000, refund_count: 1, refunded_orders: 1, refund_rate: 1 });
        expect(kpis.previous.revenue_refunded_share).to.equal((1000 - 83) / 2000);
    });

    it('nets refunds out of the night\'s revenue and the product totals', async () => {
        const data = await shop.report();
        const [night] = data.services;

        expect(night).to.include({ revenue: 6300 - (4860 - 401), orders: 2, pizzas_sold: 2 });

        const byTitle = Object.fromEntries(data.top_products.map((p) => [p.title, [p.qty, p.revenue]]));
        expect(byTitle).to.equal({ Margherita: [1, 2000], Lemonade: [1, 300] });
    });
});
