// Wait estimate after ordering (selloutPizza/specs/009-wait-estimate): how long until a paid
// order is ready, from the pizzas ahead of it in the same service and the kitchen's pace.
//
// Pace is the owner's setting (tenants.minutes_per_batch / oven_capacity) until the service has
// LIVE_PACE_MIN_ORDERS completed orders, then this service's measured pizzas-per-minute,
// clamped to within LIVE_PACE_CLAMP of the setting so one burst of taps can't swing it wildly.
// Only pizzas count, the same way inventory does (pizzaItemsQuery): drinks don't add wait.
import db from '../../db/knex.js';
import { pizzaItemsQuery, SOLD_QTY } from './ServiceStock.js';

export const LIVE_PACE_MIN_ORDERS = 3;
export const LIVE_PACE_CLAMP = 3;

const MINUTE = 60 * 1000;
const UNFINISHED = ['queued', 'in_progress'];


/**
 * Minutes per pizza: measured from this service's completions once there are enough,
 * otherwise from the setting.
 *
 * @param {{ minutesPerBatch: number, ovenCapacity: number,
 *   completions: { at: Date|string, pizzas: number }[] }} args  completions oldest first
 * @returns {{ minutesPerPizza: number, source: 'live'|'setting' }}
 */
export function kitchenPace({ minutesPerBatch, ovenCapacity, completions = [] }) {
    const setting = minutesPerBatch / ovenCapacity;

    if(completions.length >= LIVE_PACE_MIN_ORDERS) {
        const first = new Date(completions[0].at).getTime();
        const last = new Date(completions[completions.length - 1].at).getTime();
        // Pizzas finished after the first completion, over the time they took
        const pizzas = completions.slice(1).reduce((sum, c) => sum + c.pizzas, 0);
        const spanMinutes = (last - first) / MINUTE;

        if(spanMinutes > 0 && pizzas > 0) {
            const live = spanMinutes / pizzas;
            const clamped = Math.min(setting * LIVE_PACE_CLAMP, Math.max(setting / LIVE_PACE_CLAMP, live));

            return { minutesPerPizza: clamped, source: 'live' };
        }
    }

    return { minutesPerPizza: setting, source: 'setting' };
}


/**
 * Minutes from when the kitchen starts on the queue until this order is ready. Never less
 * than one bake: even an order at the front of the line has to go through the oven.
 *
 * @param {{ pizzasAhead: number, ownPizzas: number, minutesPerBatch: number,
 *   ovenCapacity: number, pace: { minutesPerPizza: number, source: string } }} args
 */
export function waitMinutes({ pizzasAhead, ownPizzas, minutesPerBatch, ovenCapacity, pace }) {
    const pizzas = pizzasAhead + ownPizzas;

    const minutes = pace.source === 'live'
        ? Math.ceil(pizzas * pace.minutesPerPizza)
        : Math.ceil(pizzas / ovenCapacity) * minutesPerBatch;

    return Math.max(minutesPerBatch, minutes);
}


const noEstimate = (kitchenStatus, ordersAhead = 0) => ({
    kitchen_status: kitchenStatus ?? null,
    orders_ahead: ordersAhead,
    wait_minutes: null,
    estimated_ready_at: null
});


function result(kitchenStatus, ordersAhead, readyAt, now) {
    return {
        kitchen_status: kitchenStatus,
        orders_ahead: ordersAhead,
        wait_minutes: Math.max(0, Math.ceil((readyAt.getTime() - now.getTime()) / MINUTE)),
        estimated_ready_at: readyAt.toISOString()
    };
}


/**
 * The wait estimate for one paid cart. Runs inside the caller's tenant-scoped transaction.
 *
 * - Queued: pizzas ahead (earlier paid, unfinished, same service) plus its own, at the
 *   kitchen's pace, from now (or from service start for an order placed before opening).
 * - In progress: one bake from when it went in, so it counts down rather than restarting.
 * - Completed, refunded, unpaid or with no pizzas: no estimate.
 *
 * @returns {Promise<{ kitchen_status: string|null, orders_ahead: number,
 *   wait_minutes: number|null, estimated_ready_at: string|null }>}
 */
export async function getQueueEstimate(cartId, { now = new Date() } = {}, knex = db) {
    const cart = await knex('carts')
        .where({ id: cartId })
        .first('id', 'tenant_id', 'service_id', 'closed_at', 'kitchen_status', 'kitchen_status_updated_at', 'refund_state');

    if(!cart?.closed_at || !cart.service_id || !UNFINISHED.includes(cart.kitchen_status) || cart.refund_state === 'full') {
        return noEstimate(cart?.kitchen_status);
    }

    const [tenant, service, own] = await Promise.all([
        knex('tenants').where({ id: cart.tenant_id }).first('minutes_per_batch', 'oven_capacity'),
        knex('service').where({ id: cart.service_id }).first('start_at'),
        pizzaItemsQuery(knex).where('c.id', cart.id).first(knex.raw(`coalesce(sum(${SOLD_QTY}), 0) as qty`))
    ]);

    const ownPizzas = Number(own?.qty || 0);
    const minutesPerBatch = tenant?.minutes_per_batch || 6;
    const ovenCapacity = tenant?.oven_capacity || 1;

    if(ownPizzas <= 0) {
        return noEstimate(cart.kitchen_status);
    }

    if(cart.kitchen_status === 'in_progress') {
        const started = new Date(cart.kitchen_status_updated_at || now);
        const readyAt = new Date(Math.max(now.getTime(), started.getTime() + minutesPerBatch * MINUTE));

        return result('in_progress', 0, readyAt, now);
    }

    const perCart = (query) => query
        .where('c.service_id', cart.service_id)
        .where((q) => q.whereNull('c.refund_state').orWhere('c.refund_state', '<>', 'full'))
        .groupBy('c.id', 'c.kitchen_status_updated_at')
        .havingRaw(`sum(${SOLD_QTY}) > 0`)
        .select('c.id', 'c.kitchen_status_updated_at as at', knex.raw(`sum(${SOLD_QTY}) as pizzas`));

    const [ahead, completions] = await Promise.all([
        perCart(pizzaItemsQuery(knex))
            .whereIn('c.kitchen_status', UNFINISHED)
            .where('c.closed_at', '<', cart.closed_at),
        perCart(pizzaItemsQuery(knex))
            .where('c.kitchen_status', 'completed')
            .orderBy('c.kitchen_status_updated_at', 'asc')
    ]);

    const pace = kitchenPace({
        minutesPerBatch,
        ovenCapacity,
        completions: completions.map((row) => ({ at: row.at, pizzas: Number(row.pizzas) }))
    });

    const minutes = waitMinutes({
        pizzasAhead: ahead.reduce((sum, row) => sum + Number(row.pizzas), 0),
        ownPizzas,
        minutesPerBatch,
        ovenCapacity,
        pace
    });

    const start = Math.max(now.getTime(), new Date(service?.start_at || now).getTime());

    return result('queued', ahead.length, new Date(start + minutes * MINUTE), now);
}
