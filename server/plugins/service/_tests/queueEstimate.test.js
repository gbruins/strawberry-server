import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import { init } from '../../../index.js';
import { withTenant } from '../../../db/withTenant.js';
import { addProductType, createTestTenant, ownerQuery } from '../../../utils/testHelpers.js';
import { getQueueEstimate, kitchenPace, waitMinutes } from '../QueueEstimate.js';
import { formatWaitRange } from '../../notifications/NotificationService.js';

export const lab = Lab.script();
const { describe, it, before, after, beforeEach } = lab;

const MIN = 60 * 1000;

// Wait estimate after ordering (selloutPizza/specs/009-wait-estimate)
describe('Queue estimate', () => {

    describe('kitchenPace', () => {
        const setting = { minutesPerBatch: 6, ovenCapacity: 2 };
        const at = (m) => new Date(Date.UTC(2026, 11, 20, 18, m));

        it('uses the setting until the service has enough completed orders', () => {
            expect(kitchenPace({ ...setting, completions: [] })).to.equal({ minutesPerPizza: 3, source: 'setting' });
            expect(kitchenPace({ ...setting, completions: [{ at: at(0), pizzas: 2 }, { at: at(5), pizzas: 2 }] }).source).to.equal('setting');
        });

        it('measures the live pace from pizzas finished after the first completion', () => {
            // 4 pizzas finished over 10 minutes after the first: 2.5 min a pizza
            const pace = kitchenPace({ ...setting, completions: [{ at: at(0), pizzas: 1 }, { at: at(4), pizzas: 2 }, { at: at(10), pizzas: 2 }] });

            expect(pace).to.equal({ minutesPerPizza: 2.5, source: 'live' });
        });

        it('keeps the live pace within 3x of the setting either way', () => {
            const burst = kitchenPace({ ...setting, completions: [{ at: at(0), pizzas: 1 }, { at: at(0), pizzas: 1 }, { at: at(1), pizzas: 4 }] });
            const crawl = kitchenPace({ ...setting, completions: [{ at: at(0), pizzas: 1 }, { at: at(30), pizzas: 1 }, { at: at(59), pizzas: 1 }] });

            expect(burst.minutesPerPizza).to.equal(1);
            expect(crawl.minutesPerPizza).to.equal(9);
        });
    });

    describe('waitMinutes', () => {
        it('counts whole bakes with the setting', () => {
            const pace = { minutesPerPizza: 3, source: 'setting' };

            // 3 ahead + 2 own = 5 pizzas, 2 at a time = 3 bakes of 6 min
            expect(waitMinutes({ pizzasAhead: 3, ownPizzas: 2, minutesPerBatch: 6, ovenCapacity: 2, pace })).to.equal(18);
        });

        it('uses the live pace per pizza, but never less than one bake', () => {
            expect(waitMinutes({ pizzasAhead: 4, ownPizzas: 1, minutesPerBatch: 6, ovenCapacity: 2, pace: { minutesPerPizza: 2.5, source: 'live' } })).to.equal(13);
            expect(waitMinutes({ pizzasAhead: 0, ownPizzas: 1, minutesPerBatch: 6, ovenCapacity: 2, pace: { minutesPerPizza: 1, source: 'live' } })).to.equal(6);
        });
    });

    describe('formatWaitRange', () => {
        it('shows the 5-minute window, never below 5–10', () => {
            expect(formatWaitRange(12)).to.equal('10–15 minutes');
            expect(formatWaitRange(15)).to.equal('15–20 minutes');
            expect(formatWaitRange(2)).to.equal('5–10 minutes');
            expect(formatWaitRange(null)).to.be.null();
        });
    });

    describe('getQueueEstimate', () => {
        let tenant;
        let service;
        let pizza;
        let soda;
        const now = new Date();

        async function order(minutesAgo, kitchenStatus, items, extra = {}) {
            const [cart] = await ownerQuery('carts').insert({
                tenant_id: tenant.tenantId,
                service_id: service.id,
                closed_at: new Date(now.getTime() - minutesAgo * MIN),
                kitchen_status: kitchenStatus,
                kitchen_status_updated_at: new Date(now.getTime() - minutesAgo * MIN),
                ...extra
            }).returning('*');

            await ownerQuery('cart_items').insert(items.map(([product, qty]) => ({
                tenant_id: tenant.tenantId,
                cart_id: cart.id,
                qty,
                product: { id: product.id, title: product.title, base_price: product.base_price }
            })));

            return cart;
        }

        const estimate = (cart) => withTenant(tenant.tenantId, (trx) => getQueueEstimate(cart.id, { now }, trx));

        before({ timeout: 20000 }, async () => {
            await init();
            tenant = await createTestTenant({ name: `Queue estimate ${Date.now()}` });
            const drinks = await addProductType(tenant.tenantId);

            [pizza, soda] = await ownerQuery('products').insert([
                { tenant_id: tenant.tenantId, title: 'Cheese', published: true, base_price: 2000, product_type: tenant.pizzaType },
                { tenant_id: tenant.tenantId, title: 'Soda', published: true, base_price: 300, product_type: drinks }
            ]).returning('*');

            // 6-minute bakes, 2 pizzas at a time
            await ownerQuery('tenants').where({ id: tenant.tenantId }).update({ minutes_per_batch: 6, oven_capacity: 2 });
        });

        beforeEach(async () => {
            await ownerQuery('cart_items').where({ tenant_id: tenant.tenantId }).del();
            await ownerQuery('carts').where({ tenant_id: tenant.tenantId }).del();
            await ownerQuery('service').where({ tenant_id: tenant.tenantId }).del();

            [service] = await ownerQuery('service').insert({
                tenant_id: tenant.tenantId,
                start_at: new Date(now.getTime() - 60 * MIN),
                end_at: new Date(now.getTime() + 120 * MIN),
                inventory_count: 40,
                max_per_order: 4
            }).returning('*');
        });

        after({ timeout: 20000 }, async () => {
            await tenant.cleanup();
        });

        it('counts the pizzas of earlier unfinished orders, ignoring drinks, refunds and finished ones', async () => {
            await order(10, 'queued', [[pizza, 2], [soda, 3]]);
            await order(9, 'in_progress', [[pizza, 1]]);
            await order(8, 'completed', [[pizza, 4]]);
            await order(7, 'queued', [[pizza, 2]], { refund_state: 'full' });
            await order(6, 'queued', [[soda, 2]]);
            const mine = await order(5, 'queued', [[pizza, 2]]);
            await order(1, 'queued', [[pizza, 4]]);

            const result = await estimate(mine);

            // 3 pizzas ahead + 2 own = 5, 2 per bake = 3 bakes of 6 min
            expect(result).to.include({ kitchen_status: 'queued', orders_ahead: 2, wait_minutes: 18 });
            expect(new Date(result.estimated_ready_at).getTime()).to.equal(now.getTime() + 18 * MIN);
        });

        it('switches to the live pace once three orders are completed', async () => {
            await order(30, 'completed', [[pizza, 1]], { kitchen_status_updated_at: new Date(now.getTime() - 20 * MIN) });
            await order(29, 'completed', [[pizza, 2]], { kitchen_status_updated_at: new Date(now.getTime() - 15 * MIN) });
            await order(28, 'completed', [[pizza, 2]], { kitchen_status_updated_at: new Date(now.getTime() - 10 * MIN) });
            const mine = await order(5, 'queued', [[pizza, 2]]);

            // 4 pizzas over 10 minutes = 2.5 min a pizza; 2 own = 5 min, but at least one 6-min bake
            expect((await estimate(mine)).wait_minutes).to.equal(6);
        });

        it('counts down one bake from when the order went in the oven', async () => {
            const mine = await order(2, 'in_progress', [[pizza, 1]]);

            expect(await estimate(mine)).to.include({ kitchen_status: 'in_progress', orders_ahead: 0, wait_minutes: 4 });
        });

        it('starts the clock at service start for an order placed before opening', async () => {
            await ownerQuery('service').where({ id: service.id }).update({ start_at: new Date(now.getTime() + 30 * MIN) });
            const mine = await order(5, 'queued', [[pizza, 1]]);

            expect((await estimate(mine)).wait_minutes).to.equal(36);
        });

        it('gives no estimate for a completed or drinks-only order', async () => {
            const done = await order(5, 'completed', [[pizza, 1]]);
            const drinks = await order(4, 'queued', [[soda, 1]]);

            expect(await estimate(done)).to.equal({ kitchen_status: 'completed', orders_ahead: 0, wait_minutes: null, estimated_ready_at: null });
            expect((await estimate(drinks)).wait_minutes).to.be.null();
        });
    });
});
