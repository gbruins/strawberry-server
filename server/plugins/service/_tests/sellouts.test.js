import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import { init } from '../../../index.js';
import { addProductType, createTestTenant, deleteTestTenant, ownerQuery } from '../../../utils/testHelpers.js';

export const lab = Lab.script();
const { describe, it, before, after } = lab;

const MIN = 60 * 1000;

// Storefront gamification: the "Fastest sellouts" leaderboard, tonight's final sell-out time and
// the "Most claimed tonight" pizza, all derived from paid carts (closed_at set).
describe('Sell-out stats', () => {
    let server;
    let tenant;
    let cheese;
    let pepperoni;
    let bread;
    let menuId;

    const storeHeader = () => ({ Authorization: `Basic ${Buffer.from(`store:${tenant.apiKey}`).toString('base64')}` });

    async function addService(startOffsetMs, durationMs, inventory) {
        const start = new Date(Date.now() + startOffsetMs);
        const [service] = await ownerQuery('service').insert({
            tenant_id: tenant.tenantId,
            start_at: start,
            end_at: new Date(start.getTime() + durationMs),
            inventory_count: inventory,
            max_per_order: 10,
            service_menu_id: menuId
        }).returning('*');

        return service;
    }

    // A paid cart, inserted directly: these tests are about the stats, not the checkout flow
    async function paidCart(service, items, paidAfterMs, { closed = true } = {}) {
        const [cart] = await ownerQuery('carts').insert({
            tenant_id: tenant.tenantId,
            service_id: service.id,
            closed_at: closed ? new Date(new Date(service.start_at).getTime() + paidAfterMs) : null,
            checkout_expires_at: closed ? null : new Date(Date.now() + 30 * MIN)
        }).returning('*');

        await ownerQuery('cart_items').insert(items.map(([product, qty]) => ({
            tenant_id: tenant.tenantId,
            cart_id: cart.id,
            qty,
            product: { id: product.id, title: product.title, base_price: product.base_price }
        })));

        return cart;
    }

    const getSellouts = () => server.inject({ method: 'GET', url: '/api/v1/services/sellouts', headers: storeHeader() });
    const getState = () => server.inject({ method: 'GET', url: '/api/v1/services/next', headers: storeHeader() });

    before({ timeout: 20000 }, async () => {
        server = await init();
        tenant = await createTestTenant({ name: 'Sellouts test tenant', withApiKey: true });
        const breadType = await addProductType(tenant.tenantId, { name: 'Bread', slug: 'bread' });

        [cheese, pepperoni, bread] = await ownerQuery('products').insert([
            { tenant_id: tenant.tenantId, title: 'Cheese', published: true, base_price: 2000, product_type: tenant.pizzaType },
            { tenant_id: tenant.tenantId, title: 'Pepperoni', published: true, base_price: 2000, product_type: tenant.pizzaType },
            { tenant_id: tenant.tenantId, title: 'Sourdough', published: true, base_price: 800, product_type: breadType }
        ]).returning('*');

        const [menu] = await ownerQuery('service_menus').insert({ tenant_id: tenant.tenantId, title: 'Menu', published: true }).returning('*');
        menuId = menu.id;
        await ownerQuery('service_menu_products').insert([cheese, pepperoni, bread].map((p, i) => ({
            tenant_id: tenant.tenantId, service_menu_id: menu.id, product_id: p.id, ordinal: i
        })));
    });

    after({ timeout: 10000 }, async () => {
        await ownerQuery('cart_items').where({ tenant_id: tenant.tenantId }).del();
        await ownerQuery('carts').where({ tenant_id: tenant.tenantId }).del();
        await ownerQuery('service').where({ tenant_id: tenant.tenantId }).del();
        await ownerQuery('service_menu_products').where({ tenant_id: tenant.tenantId }).del();
        await ownerQuery('service_menus').where({ tenant_id: tenant.tenantId }).del();
        await tenant.cleanup();
        await server.stop();
    });

    it('ranks fully paid-out services by time to sell out, ignoring holds, bread and unfinished nights', { timeout: 20000 }, async () => {
        const DAY = 24 * 60 * MIN;

        // Sold out after 50 min: the 4th pizza (over-fill counts) is paid then
        const slow = await addService(-3 * DAY, 3 * 60 * MIN, 4);
        await paidCart(slow, [[cheese, 2]], 10 * MIN);
        await paidCart(slow, [[pepperoni, 3]], 50 * MIN);

        // Sold out after 20 min; the bread paid earlier must not count toward the pizzas
        const fast = await addService(-2 * DAY, 3 * 60 * MIN, 3);
        await paidCart(fast, [[bread, 5]], 5 * MIN);
        await paidCart(fast, [[cheese, 3], [bread, 1]], 20 * MIN);

        // Never sold out: only 2 of 4 paid, and a held (unpaid) cart for the rest
        const unfinished = await addService(-1 * DAY, 3 * 60 * MIN, 4);
        await paidCart(unfinished, [[cheese, 2]], 5 * MIN);
        await paidCart(unfinished, [[cheese, 2]], 0, { closed: false });

        const res = await getSellouts();

        expect(res.statusCode).to.equal(200);
        expect(res.result.data.map((r) => [r.service_id, r.sold_out_after_seconds])).to.equal([
            [fast.id, 20 * 60],
            [slow.id, 50 * 60]
        ]);
        expect(res.result.data[0].start_at).to.equal(new Date(fast.start_at).toISOString());
    });

    it('reports tonight\'s most claimed pizza, and the final time only once every pizza is paid', { timeout: 20000 }, async () => {
        const tonight = await addService(-30 * MIN, 3 * 60 * MIN, 5);

        let state = (await getState()).result.data;
        expect(state.status).to.equal('open');
        expect(state.most_claimed_product_id).to.be.null();
        expect(state.service.sold_out_after_seconds).to.be.null();

        await paidCart(tonight, [[cheese, 1], [pepperoni, 2], [bread, 6]], 5 * MIN);
        // Held, not paid: sold out for the storefront, but no final time yet
        const held = await paidCart(tonight, [[cheese, 2]], 0, { closed: false });

        state = (await getState()).result.data;
        expect(state.status).to.equal('sold_out');
        expect(state.most_claimed_product_id).to.equal(pepperoni.id);
        expect(state.service.sold_out_after_seconds).to.be.null();

        await ownerQuery('carts').where({ id: held.id }).update({
            closed_at: new Date(new Date(tonight.start_at).getTime() + 12 * MIN),
            checkout_expires_at: null
        });

        state = (await getState()).result.data;
        expect(state.service.sold_out_after_seconds).to.equal(12 * 60);
    });
});


// specs/008-admin-refunds: a pizza a refund returned to stock is available again and doesn't
// count toward selling out
describe('Pizzas returned to stock by a refund', () => {
    let server;
    let shop;

    const storeHeader = () => ({ Authorization: `Basic ${Buffer.from(`store:${shop.apiKey}`).toString('base64')}` });
    const getState = async () => (await server.inject({ method: 'GET', url: '/api/v1/services/next', headers: storeHeader() })).result.data;

    before({ timeout: 20000 }, async () => {
        server = await init();
        shop = await createTestTenant({ name: `Restock test ${Date.now()}`, withApiKey: true, product: { title: 'Cheese', base_price: 2000 } });
    });

    after({ timeout: 10000 }, async () => {
        await deleteTestTenant(shop.tenantId);
        await server.stop();
    });

    it('raises what is left and stops the night counting as sold out', { timeout: 20000 }, async () => {
        const start = new Date(Date.now() - 30 * MIN);
        const [service] = await ownerQuery('service').insert({
            tenant_id: shop.tenantId, start_at: start, end_at: new Date(start.getTime() + 3 * 60 * MIN), inventory_count: 2, max_per_order: 4
        }).returning('*');
        const [cart] = await ownerQuery('carts').insert({
            tenant_id: shop.tenantId, service_id: service.id, closed_at: new Date(start.getTime() + 5 * MIN)
        }).returning('*');
        const [item] = await ownerQuery('cart_items').insert({
            tenant_id: shop.tenantId, cart_id: cart.id, qty: 2, product: { id: shop.product.id, title: 'Cheese', base_price: 2000 }
        }).returning('*');

        let state = await getState();
        expect(state.remaining).to.equal(0);
        expect(state.service.sold_out_after_seconds).to.equal(5 * 60);

        await ownerQuery('cart_items').where({ id: item.id }).update({ restocked_qty: 1 });

        state = await getState();
        expect(state.remaining).to.equal(1);
        expect(state.status).to.equal('open');
        expect(state.service.sold_out_after_seconds).to.be.null();
    });
});
