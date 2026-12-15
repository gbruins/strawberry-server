import Boom from '@hapi/boom';
import { randomUUID as uuidv4 } from 'node:crypto';
import db from '../../db/knex.js';
import { withTenant } from '../../db/withTenant.js';
import { PIZZA_SLUG } from '../productTypes/builtInProductTypes.js';
import { joinProductType } from '../service/ServiceStock.js';
import { touchServiceActivity } from '../service/ServiceActivity.js';
import { customAmount, itemsAmount, splitAcrossLines, unitAmount } from './refundAmounts.js';
import { getStripeRefundClient } from './stripeRefunds.js';

// Refunds of paid orders (selloutPizza/specs/008-admin-refunds; contract in contracts/refunds.md,
// rules in data-model.md and research R2–R5). Every amount is computed and capped here, under the
// cart's row lock, from what the customer actually paid (constitution I). The admin only shows
// previews of these answers.

// Refunds that count as money gone back to the customer
const COUNTING = ['succeeded', 'pending'];

const toIso = (v) => (v ? new Date(v).toISOString() : null);

function refundError(status, code, message) {
    const builders = { 400: Boom.badRequest, 404: Boom.notFound, 409: Boom.conflict, 502: Boom.badGateway };
    return (builders[status] ?? Boom.badImplementation)(message, { code });
}

function stripeStatus(status) {
    return { succeeded: 'succeeded', pending: 'pending', requires_action: 'pending', failed: 'failed', canceled: 'canceled' }[status] ?? 'pending';
}

function isRunning(service, now) {
    return !!service && new Date(service.start_at) <= now && now < new Date(service.end_at);
}


/** The paid cart, or a 404/409 explaining why it can't be refunded. Locks it when `lock`. */
async function loadPaidCart(cartId, trx, { lock = false } = {}) {
    const query = trx('carts').where({ id: cartId }).whereNull('deleted_at');
    const cart = await (lock ? query.forUpdate() : query).first();

    if (!cart) {
        throw refundError(404, 'not_found', 'Order not found');
    }

    if (!cart.closed_at) {
        throw refundError(409, 'not_paid', 'Only paid orders can be refunded');
    }

    return cart;
}


/**
 * Orders paid before paid_total was recorded: ask Stripe what was actually received, once, and
 * keep it. Without a payment intent there is nothing to refund through.
 */
async function ensurePaidTotal(cart, trx) {
    if (Number.isInteger(cart.paid_total)) {
        return cart;
    }

    if (!cart.stripe_payment_intent_id) {
        throw refundError(409, 'not_paid', 'This order has no card payment to refund');
    }

    const paidTotal = await getStripeRefundClient().amountReceived(cart.stripe_payment_intent_id);
    const paidSubtotal = Math.max(0, paidTotal - (cart.sales_tax || 0));

    await trx('carts').where({ id: cart.id }).update({ paid_total: paidTotal, paid_subtotal: paidSubtotal });
    return { ...cart, paid_total: paidTotal, paid_subtotal: paidSubtotal };
}


/** The order's items with what's left to refund of each, and its refunded and refundable totals. */
async function loadItems(cart, trx) {
    const items = await trx('cart_items as ci')
        .leftJoin('products as p', trx.raw(`p.id = (ci.product->>'id')::uuid`))
        .leftJoin('product_types as pt', joinProductType)
        .where('ci.cart_id', cart.id)
        .whereNull('ci.deleted_at')
        .orderBy([{ column: 'ci.created_at', order: 'asc' }, { column: 'ci.id', order: 'asc' }])
        .select('ci.id', 'ci.qty', 'ci.product', 'ci.charged_unit_amount', 'ci.restocked_qty', trx.raw('coalesce(pt.slug = ?, false) as is_pizza', [PIZZA_SLUG]));

    const refundedRows = await trx('refund_items as ri')
        .join('refunds as r', 'r.id', 'ri.refund_id')
        .where('r.cart_id', cart.id)
        .whereIn('r.status', COUNTING)
        .groupBy('ri.cart_item_id')
        .select('ri.cart_item_id', trx.raw('sum(ri.qty)::int as qty'));
    const refundedBy = new Map(refundedRows.map((r) => [r.cart_item_id, Number(r.qty)]));

    const totals = await trx('refunds').where({ cart_id: cart.id }).whereIn('status', COUNTING).first(trx.raw('coalesce(sum(amount), 0)::int as total'));
    const refundedTotal = Number(totals?.total ?? 0);

    return {
        items: items.map((item) => {
            const refundedQty = refundedBy.get(item.id) ?? 0;
            return {
                cart_item_id: item.id,
                title: item.product?.title ?? '',
                qty: item.qty,
                refunded_qty: refundedQty,
                refundable_qty: Math.max(0, item.qty - refundedQty),
                unit_amount: unitAmount(item),
                is_pizza: !!item.is_pizza,
                restocked_qty: item.restocked_qty
            };
        }),
        refundedTotal,
        refundable: Math.max(0, cart.paid_total - refundedTotal)
    };
}


/** The order's refunds, newest first, with their items. */
async function loadRefunds(cartId, trx) {
    const refunds = await trx('refunds').where({ cart_id: cartId }).orderBy([{ column: 'created_at', order: 'desc' }, { column: 'id', order: 'desc' }]);

    if (!refunds.length) {
        return [];
    }

    const items = await trx('refund_items as ri')
        .join('cart_items as ci', 'ci.id', 'ri.cart_item_id')
        .whereIn('ri.refund_id', refunds.map((r) => r.id))
        .select('ri.refund_id', 'ri.cart_item_id', 'ri.qty', 'ri.amount', 'ri.tax', trx.raw(`ci.product->>'title' as title`));

    return refunds.map((r) => formatRefund(r, items.filter((i) => i.refund_id === r.id)));
}


function formatRefund(r, items = []) {
    return {
        id: r.id,
        kind: r.kind,
        source: r.source,
        amount: r.amount,
        tax: r.tax,
        status: r.status,
        reason: r.reason,
        restocked: r.restocked,
        created_by_email: r.created_by_email,
        created_at: toIso(r.created_at),
        email_status: r.email_status,
        stripe_refund_id: r.stripe_refund_id,
        items: items.map((i) => ({ cart_item_id: i.cart_item_id, title: i.title ?? '', qty: i.qty, amount: i.amount, tax: i.tax }))
    };
}


/** Keeps carts.refunded_total and refund_state in step with the order's refunds. */
export async function recomputeCartRefundState(cartId, trx) {
    const cart = await trx('carts').where({ id: cartId }).first('paid_total');
    const row = await trx('refunds').where({ cart_id: cartId }).whereIn('status', COUNTING).first(trx.raw('coalesce(sum(amount), 0)::int as total'));
    const total = Number(row?.total ?? 0);
    const paid = cart?.paid_total ?? 0;
    const state = total <= 0 ? null : (paid > 0 && total >= paid ? 'full' : 'partial');

    await trx('carts').where({ id: cartId }).update({ refunded_total: total, refund_state: state, updated_at: trx.fn.now() });
    return { refunded_total: total, refund_state: state };
}


/** GET /cart/refunds: the order's refund state (contract shape). */
export async function getRefundState(cartId, ctx, trx = db) {
    let cart = await loadPaidCart(cartId, trx);
    cart = await ensurePaidTotal(cart, trx);

    const { items, refundedTotal, refundable } = await loadItems(cart, trx);
    const service = cart.service_id ? await trx('service').where({ id: cart.service_id }).first('start_at', 'end_at') : null;
    const running = isRunning(service, ctx.now);

    return {
        cart_id: cart.id,
        paid: true,
        paid_total: cart.paid_total,
        paid_subtotal: cart.paid_subtotal ?? Math.max(0, cart.paid_total - (cart.sales_tax || 0)),
        sales_tax: cart.sales_tax || 0,
        refunded_total: refundedTotal,
        refundable,
        refund_state: cart.refund_state,
        service_running: running,
        can_restock: running && refundable > 0 && items.some((i) => i.is_pizza && i.refundable_qty > 0),
        items,
        refunds: await loadRefunds(cart.id, trx)
    };
}


/**
 * Works out a refund request against the order's current state: which item quantities it covers,
 * the amount, and its tax split. Shared by the preview and the real refund, so they always agree.
 */
function planRefund(body, cart, { items, refundable }) {
    if (refundable <= 0) {
        throw refundError(409, 'nothing_refundable', 'This order has already been fully refunded');
    }

    const salesTax = cart.sales_tax || 0;
    const paidSubtotal = cart.paid_subtotal ?? Math.max(0, cart.paid_total - salesTax);
    const byId = new Map(items.map((i) => [i.cart_item_id, i]));

    if (body.kind === 'custom') {
        if (!Number.isInteger(body.amount) || body.amount <= 0) {
            throw refundError(400, 'invalid_refund', 'Enter an amount greater than zero');
        }

        if (body.amount > refundable) {
            throw refundError(409, 'exceeds_refundable', `That's more than the ${refundable} cents left to refund`);
        }

        const { preTax, tax, amount } = customAmount({ amount: body.amount, salesTax, paidTotal: cart.paid_total });
        return { kind: 'custom', amount, tax, preTax, lines: [] };
    }

    let selection;

    if (body.kind === 'full') {
        selection = items.filter((i) => i.refundable_qty > 0).map((i) => ({ item: i, qty: i.refundable_qty }));
    }
    else if (body.kind === 'items') {
        if (!Array.isArray(body.items) || !body.items.length) {
            throw refundError(400, 'invalid_refund', 'Pick at least one item to refund');
        }

        const wanted = new Map();

        for (const { cart_item_id: id, qty } of body.items) {
            if (!byId.has(id)) {
                throw refundError(400, 'invalid_refund', 'That item is not part of this order');
            }

            wanted.set(id, (wanted.get(id) ?? 0) + qty);
        }

        selection = [...wanted].map(([id, qty]) => {
            const item = byId.get(id);

            if (qty > item.refundable_qty) {
                throw refundError(400, 'invalid_refund', `Only ${item.refundable_qty} of "${item.title}" can still be refunded`);
            }

            return { item, qty };
        });
    }
    else {
        throw refundError(400, 'invalid_refund', 'Unknown refund kind');
    }

    const lines = selection.map(({ item, qty }) => ({ unit: item.unit_amount, qty, item }));
    const coversAllRemaining = body.kind === 'full'
        || items.every((i) => i.refundable_qty === (selection.find((s) => s.item.cart_item_id === i.cart_item_id)?.qty ?? 0));
    const { preTax, tax, amount } = itemsAmount({ lines, salesTax, paidSubtotal, refundable, coversAllRemaining });

    if (amount > refundable) {
        throw refundError(409, 'exceeds_refundable', `That's more than the ${refundable} cents left to refund`);
    }

    const parts = splitAcrossLines(lines, { preTax, tax });

    return {
        kind: body.kind,
        amount,
        tax,
        preTax,
        lines: lines.map((line, i) => ({ cart_item_id: line.item.cart_item_id, qty: line.qty, is_pizza: line.item.is_pizza, ...parts[i] }))
    };
}


/** POST /cart/refund/preview: the exact amount a refund would be, without making it. */
export async function previewRefund(body, ctx, trx = db) {
    let cart = await loadPaidCart(body.id, trx);
    cart = await ensurePaidTotal(cart, trx);

    const state = await loadItems(cart, trx);
    const plan = planRefund(body, cart, state);
    const service = cart.service_id ? await trx('service').where({ id: cart.service_id }).first('start_at', 'end_at') : null;
    const restockable = isRunning(service, ctx.now) ? plan.lines.filter((l) => l.is_pizza).reduce((sum, l) => sum + l.qty, 0) : 0;

    return {
        amount: plan.amount,
        tax: plan.tax,
        pre_tax: plan.preTax,
        refundable_after: state.refundable - plan.amount,
        restockable_pizzas: restockable
    };
}


/**
 * POST /cart/refund (research R2). Under the cart's row lock: repeat check by request_id,
 * compute and cap the amount, record the refund as pending, refund through Stripe with the
 * refund's id as idempotency key, then store Stripe's answer, return stock if asked and allowed,
 * and update the order's refund state. A Stripe error rolls the whole transaction back.
 *
 * @param {object} ctx { now, tenantId, adminUserId, adminEmail }
 * @returns {Promise<{ refund, restock_applied, refundable, email }>} `email` is queued by the
 *   controller and sent after the commit
 */
export async function createRefund(body, ctx, trx = db) {
    let cart = await loadPaidCart(body.id, trx, { lock: true });

    // Checked under the lock, so two copies of the same request can't both get through
    const repeat = await trx('refunds').where({ request_id: body.request_id }).first();

    if (repeat) {
        const state = await loadItems(cart, trx);
        const [refund] = (await loadRefunds(cart.id, trx)).filter((r) => r.id === repeat.id);
        return { refund, restock_applied: repeat.restocked, refundable: state.refundable, email: null };
    }

    cart = await ensurePaidTotal(cart, trx);

    if (!cart.stripe_payment_intent_id) {
        throw refundError(409, 'not_paid', 'This order has no card payment to refund');
    }

    const state = await loadItems(cart, trx);
    const plan = planRefund(body, cart, state);
    const refundId = uuidv4();

    await trx('refunds').insert({
        id: refundId,
        tenant_id: ctx.tenantId,
        cart_id: cart.id,
        kind: plan.kind,
        source: 'admin',
        amount: plan.amount,
        tax: plan.tax,
        status: 'pending',
        reason: body.reason?.trim() || null,
        created_by: ctx.adminUserId ?? null,
        created_by_email: ctx.adminEmail ?? null,
        request_id: body.request_id
    });

    if (plan.lines.length) {
        await trx('refund_items').insert(plan.lines.map((line) => ({
            tenant_id: ctx.tenantId,
            refund_id: refundId,
            cart_item_id: line.cart_item_id,
            qty: line.qty,
            amount: line.amount,
            tax: line.tax
        })));
    }

    let stripeRefund;

    try {
        stripeRefund = await getStripeRefundClient().createRefund({
            paymentIntent: cart.stripe_payment_intent_id,
            amount: plan.amount,
            metadata: { refund_id: refundId, cart_id: cart.id, tenant_id: ctx.tenantId, kind: plan.kind },
            idempotencyKey: refundId
        });
    }
    catch (err) {
        global.logger.error('Refund: Stripe refused the refund', { meta: { cart_id: cart.id, refund_id: refundId, message: err.message } });
        throw refundError(409, 'stripe_refund_failed', `Stripe couldn't make this refund: ${err.message}`);
    }

    const status = stripeStatus(stripeRefund.status);

    if (status === 'failed' || status === 'canceled') {
        throw refundError(409, 'stripe_refund_failed', 'Stripe reported this refund as failed');
    }

    await trx('refunds').where({ id: refundId }).update({ stripe_refund_id: stripeRefund.id, status, updated_at: trx.fn.now() });

    // Return pizzas to stock only for full/item refunds, only while the service is still running
    // (checked now, under the lock), and never past what was ordered
    let restockApplied = false;
    const pizzaLines = plan.lines.filter((l) => l.is_pizza);

    if (body.restock && plan.kind !== 'custom' && pizzaLines.length) {
        const service = cart.service_id ? await trx('service').where({ id: cart.service_id }).first('start_at', 'end_at') : null;

        if (isRunning(service, ctx.now)) {
            for (const line of pizzaLines) {
                await trx('cart_items').where({ id: line.cart_item_id }).update({ restocked_qty: trx.raw('least(qty, restocked_qty + ?)', [line.qty]) });
            }

            await trx('refunds').where({ id: refundId }).update({ restocked: true });
            await touchServiceActivity(ctx.tenantId, trx);
            restockApplied = true;
        }
    }

    const { refund_state: refundState } = await recomputeCartRefundState(cart.id, trx);

    // A fully refunded order leaves the kitchen board, which refetches on this signal
    if (refundState === 'full' && !restockApplied) {
        await touchServiceActivity(ctx.tenantId, trx);
    }

    const after = await loadItems(cart, trx);
    const [refund] = (await loadRefunds(cart.id, trx)).filter((r) => r.id === refundId);
    const tenant = await trx('tenants').where({ id: ctx.tenantId }).first('name');
    const titles = new Map(state.items.map((i) => [i.cart_item_id, i.title]));

    return {
        refund,
        restock_applied: restockApplied,
        refundable: after.refundable,
        email: {
            refundId,
            tenantId: ctx.tenantId,
            tenantName: tenant?.name ?? '',
            billingEmail: cart.billing_email,
            pickupCode: cart.pickup_code,
            currency: cart.currency || 'usd',
            amount: plan.amount,
            isFull: refundState === 'full',
            items: plan.lines.map((l) => ({ name: titles.get(l.cart_item_id) ?? '', quantity: l.qty })),
            reason: plan.kind === 'custom' ? (body.reason?.trim() || '') : ''
        }
    };
}


/**
 * Records refunds Stripe reports (research R4): finds the order by its payment intent, then,
 * in that shop's transaction, upserts every refund Stripe has for the payment by its Stripe id
 * (or our metadata.refund_id), so the app always matches Stripe whatever order events arrive in,
 * and repeats change nothing. Refunds made outside the admin get kind 'stripe', no items, no
 * stock change and no email.
 *
 * @returns {Promise<{ handled: boolean }>}
 */
export async function syncFromStripe(paymentIntent) {
    if (!paymentIntent) {
        return { handled: false };
    }

    const { rows: [match] } = await db.raw('SELECT * FROM app_payment_intent_cart(?)', [paymentIntent]);

    if (!match) {
        global.logger.info('Refund sync: no order for this payment intent', { meta: { payment_intent: paymentIntent } });
        return { handled: false };
    }

    await withTenant(match.tenant_id, async (trx) => {
        const cart = await trx('carts').where({ id: match.cart_id }).forUpdate().first();
        const paidTotal = Number.isInteger(cart.paid_total) ? cart.paid_total : (await ensurePaidTotal(cart, trx)).paid_total;
        const stripeRefunds = await getStripeRefundClient().listRefunds(paymentIntent);
        let changed = false;

        for (const sr of stripeRefunds) {
            const status = stripeStatus(sr.status);
            const ours = await trx('refunds')
                .where({ cart_id: cart.id })
                .where((q) => {
                    q.where({ stripe_refund_id: sr.id });

                    if (sr.metadata?.refund_id) {
                        q.orWhere({ id: sr.metadata.refund_id });
                    }
                })
                .first();

            if (ours) {
                if (ours.status !== status || ours.stripe_refund_id !== sr.id) {
                    await trx('refunds').where({ id: ours.id }).update({ status, stripe_refund_id: sr.id, updated_at: trx.fn.now() });
                    changed = true;

                    if ((status === 'failed' || status === 'canceled') && ours.restocked) {
                        global.logger.error('Refund failed after its pizzas were returned to stock; review the order', {
                            meta: { cart_id: cart.id, refund_id: ours.id }
                        });
                    }
                }
                continue;
            }

            const { tax } = customAmount({ amount: sr.amount, salesTax: cart.sales_tax || 0, paidTotal });
            const fromAdmin = !!sr.metadata?.refund_id;

            await trx('refunds').insert({
                id: fromAdmin && /^[0-9a-f-]{36}$/i.test(sr.metadata.refund_id) ? sr.metadata.refund_id : uuidv4(),
                tenant_id: match.tenant_id,
                cart_id: cart.id,
                kind: fromAdmin && ['full', 'items', 'custom'].includes(sr.metadata.kind) ? sr.metadata.kind : 'stripe',
                source: fromAdmin ? 'admin' : 'stripe',
                amount: sr.amount,
                tax,
                status,
                stripe_refund_id: sr.id,
                created_at: sr.created ? new Date(sr.created * 1000) : trx.fn.now()
            });
            changed = true;

            if (fromAdmin) {
                global.logger.error('Refund sync: an admin refund reached Stripe but was not saved; recorded from Stripe without items', {
                    meta: { cart_id: cart.id, refund_id: sr.metadata.refund_id, stripe_refund_id: sr.id }
                });
            }
        }

        if (changed) {
            const { refund_state: state } = await recomputeCartRefundState(cart.id, trx);

            if (state === 'full') {
                await touchServiceActivity(match.tenant_id, trx);
            }
        }
    });

    return { handled: true };
}
