import db from '../../db/knex.js';
import { PIZZA_SLUG } from '../productTypes/builtInProductTypes.js';
import { joinProductType, paidPizzaRunningTotals, SOLD_QTY } from '../service/ServiceStock.js';
import { resolveRange } from './reportRange.js';

// The admin dashboard report (selloutPizza/specs/007-admin-dashboard; contract in
// contracts/dashboard-report.md, rules in data-model.md). Every figure is computed here from
// stored rows (constitution I). Queries run in the request's tenant transaction, so RLS scopes
// every table to the signed-in admin's shop. All timestamps leave as UTC ISO strings.
//
// One transaction is one connection, so every statement is a sequential round trip to the
// database. Sections therefore fetch what they need in as few statements as possible (about
// nine for the whole report): see T052 in tasks.md for the measurements behind this.

export const AFTER_OPEN_BUCKETS = [
    '0-5', '5-10', '10-15', '15-20', '20-25', '25-30', '30-35', '35-40', '40-45', '45-50', '50-55', '55-60',
    '60-90', '90-120', '120+'
];

export const TOP_PRODUCTS_LIMIT = 10;
export const RECENT_ORDERS_LIMIT = 5;

export const toIso = (v) => (v ? new Date(v).toISOString() : null);


const toInt = (v) => Number(v ?? 0);

// An item's pre-tax revenue: quantity times the price snapshot taken when it was added, the same
// rule as CartItemService's price_subtotal (research R5)
const ITEM_REVENUE = `ci.qty * coalesce((ci.product->>'base_price')::int, 0)`;

/**
 * Non-deleted items of non-deleted paid carts, with the product's *current* type joined as `pt`
 * (the inventory rule in ServiceStock.js). Items whose product no longer exists get no type,
 * so they count as "other".
 */
function paidItems(knex) {
    return knex('cart_items as ci')
        .join('carts as c', 'c.id', 'ci.cart_id')
        .leftJoin('products as p', knex.raw(`p.id = (ci.product->>'id')::uuid`))
        .leftJoin('product_types as pt', joinProductType)
        .whereNull('ci.deleted_at')
        .whereNull('c.deleted_at')
        .whereNotNull('c.closed_at');
}

// Each item's succeeded item refunds (specs/008-admin-refunds): quantity and pre-tax amount
const ITEM_REFUNDS = `left join lateral (
    select coalesce(sum(ri.qty), 0) as qty, coalesce(sum(ri.amount), 0) as amount
    from refund_items ri join refunds r on r.id = ri.refund_id
    where ri.cart_item_id = ci.id and r.status = 'succeeded'
) ir on true`;

const paidInPeriod = (query, { from, to }) => query.where('c.closed_at', '>=', from).where('c.closed_at', '<', to);

function serviceStatus(service, now) {
    if(new Date(service.start_at) > now) return 'upcoming';
    if(new Date(service.end_at) > now) return 'in_progress';
    return 'ended';
}

/**
 * Per-service figures for every service that started in `window` (data-model.md "Service row"),
 * in one statement: paid orders, pre-tax revenue, paid pizzas, and when it sold out. Sell-out
 * time reuses `paidPizzaRunningTotals`, the same derivation as the storefront's "Fastest
 * sellouts" (ServiceSellouts.js), so the two always agree. Pizzas count by the product's current
 * type, the inventory rule in ServiceStock.js.
 */
export async function serviceStatsFor(window, ctx, knex = db) {
    const inWindow = knex.select('id').from('svc');
    const paidCartsOfWindow = (q) => q
        .whereIn('c.service_id', inWindow)
        .whereNotNull('c.closed_at')
        .whereNull('c.deleted_at');

    // Grouped once per table rather than per service, so a year of services stays one cheap scan
    return knex
        .with('svc', (q) => q.from('service as s')
            .where('s.start_at', '>=', window.from)
            .where('s.start_at', '<', window.to)
            .select('s.id', 's.start_at', 's.end_at', 's.inventory_count'))
        .with('orders', (q) => q.from('carts as c')
            .modify(paidCartsOfWindow)
            .groupBy('c.service_id')
            .select('c.service_id', knex.raw('count(*)::int as orders')))
        .with('items', paidItems(knex)
            .whereIn('c.service_id', inWindow)
            .groupBy('c.service_id')
            .select(
                'c.service_id',
                knex.raw(`sum(${ITEM_REVENUE})::bigint as revenue`),
                knex.raw(`(coalesce(sum(${SOLD_QTY}) filter (where pt.slug = ?), 0))::int as pizzas_sold`, [PIZZA_SLUG])
            ))
        // Pre-tax money refunded on each night's orders (specs/008-admin-refunds)
        .with('refunded', (q) => q.from('refunds as r')
            .join('carts as c', 'c.id', 'r.cart_id')
            .modify(paidCartsOfWindow)
            .where('r.status', 'succeeded')
            .groupBy('c.service_id')
            .select('c.service_id', knex.raw('sum(r.amount - r.tax)::bigint as pre_tax')))
        .with('paid', paidPizzaRunningTotals(knex).whereIn('c.service_id', inWindow))
        .with('sold_out', (q) => q.from('paid')
            .join('svc', 'svc.id', 'paid.service_id')
            .where('svc.inventory_count', '>', 0)
            .whereRaw('paid.total >= svc.inventory_count')
            .groupBy('paid.service_id')
            .select('paid.service_id', knex.raw('min(paid.closed_at) as sold_out_at')))
        .from('svc')
        .leftJoin('orders', 'orders.service_id', 'svc.id')
        .leftJoin('items', 'items.service_id', 'svc.id')
        .leftJoin('sold_out', 'sold_out.service_id', 'svc.id')
        .leftJoin('refunded', 'refunded.service_id', 'svc.id')
        .select(
            'svc.id', 'svc.start_at', 'svc.end_at', 'svc.inventory_count',
            knex.raw('coalesce(orders.orders, 0) as orders'),
            knex.raw('coalesce(items.revenue, 0) - coalesce(refunded.pre_tax, 0) as revenue'),
            knex.raw('coalesce(items.pizzas_sold, 0) as pizzas_sold'),
            'sold_out.sold_out_at'
        )
        .orderBy([{ column: 'svc.start_at', order: 'asc' }, { column: 'svc.id', order: 'asc' }]);
}

const startsIn = (row, { from, to }) => {
    const start = new Date(row.start_at);
    return start >= from && start < to;
};


/**
 * Headline figures for each period `{ from, to }` (data-model.md "KPI set"), in one statement for
 * all periods (current and previous). Orders fall in a period by when they were paid. Sell-through
 * covers services that started in it, have started by now, and offer pizzas; those come from
 * `stats` (serviceStatsFor over all the periods).
 */
export async function kpisFor(periods, ctx, stats, knex = db) {
    const lo = new Date(Math.min(...periods.map((p) => p.from.getTime())));
    const hi = new Date(Math.max(...periods.map((p) => p.to.getTime())));
    const inPeriod = 'c.closed_at >= ? and c.closed_at < ?';

    const row = await knex('carts as c')
        // Each paid cart's pre-tax revenue and pizza count, from its non-deleted items
        .joinRaw(`left join lateral (
            select sum(${ITEM_REVENUE}) as revenue, sum(${SOLD_QTY}) filter (where pt.slug = ?) as pizzas
            from cart_items ci
            left join products p on p.id = (ci.product->>'id')::uuid
            left join product_types pt on pt.value = p.product_type and pt.tenant_id = p.tenant_id
            where ci.cart_id = c.id and ci.deleted_at is null
        ) i on true`, [PIZZA_SLUG])
        .whereNotNull('c.closed_at')
        .whereNull('c.deleted_at')
        .where('c.closed_at', '>=', lo)
        .where('c.closed_at', '<', hi)
        .first(...periods.flatMap((p, k) => [
            knex.raw(`(count(*) filter (where ${inPeriod}))::int as orders_${k}`, [p.from, p.to]),
            knex.raw(`coalesce(sum(c.sales_tax) filter (where ${inPeriod}), 0)::bigint as tax_${k}`, [p.from, p.to]),
            knex.raw(`coalesce(sum(i.revenue) filter (where ${inPeriod}), 0)::bigint as revenue_${k}`, [p.from, p.to]),
            knex.raw(`coalesce(sum(i.pizzas) filter (where ${inPeriod}), 0)::int as pizzas_${k}`, [p.from, p.to]),
            // Orders paid in the period that have had any refund, whenever it was made
            knex.raw(`(count(*) filter (where ${inPeriod} and exists (
                select 1 from refunds rr where rr.cart_id = c.id and rr.status = 'succeeded'
            )))::int as refunded_orders_${k}`, [p.from, p.to])
        ]));

    // Refunds count in the period they were made (specs/008-admin-refunds, research R8). A fully
    // refunded order counts in the period of its last refund. One statement for every period.
    const inRefundPeriod = 'r.created_at >= ? and r.created_at < ?';
    const refunds = await knex('refunds as r')
        .where('r.status', 'succeeded')
        .where('r.created_at', '>=', lo)
        .where('r.created_at', '<', hi)
        .first(...periods.flatMap((p, k) => [
            knex.raw(`coalesce(sum(r.amount) filter (where ${inRefundPeriod}), 0)::bigint as refunds_${k}`, [p.from, p.to]),
            knex.raw(`coalesce(sum(r.tax) filter (where ${inRefundPeriod}), 0)::bigint as refunds_tax_${k}`, [p.from, p.to]),
            knex.raw(`(count(*) filter (where ${inRefundPeriod}))::int as refund_count_${k}`, [p.from, p.to]),
            knex.raw(`(select count(*) from (
                select c2.id, max(r2.created_at) as last_at from carts c2 join refunds r2 on r2.cart_id = c2.id
                where c2.refund_state = 'full' and r2.status = 'succeeded' group by c2.id
            ) f where f.last_at >= ? and f.last_at < ?)::int as fully_refunded_${k}`, [p.from, p.to])
        ]));

    return periods.map((period, k) => {
        const offering = stats.filter((s) => startsIn(s, period) && new Date(s.start_at) <= ctx.now && toInt(s.inventory_count) > 0);
        const pizzasOffered = offering.reduce((sum, s) => sum + toInt(s.inventory_count), 0);
        const soldOfOffered = offering.reduce((sum, s) => sum + toInt(s.pizzas_sold), 0);
        const orders = toInt(row?.[`orders_${k}`]);
        const revenue = toInt(row?.[`revenue_${k}`]);
        const refunded = toInt(refunds?.[`refunds_${k}`]);
        const refundedTax = toInt(refunds?.[`refunds_tax_${k}`]);
        const refundedOrders = toInt(row?.[`refunded_orders_${k}`]);

        return {
            // Net of refunds; the average order stays on what customers paid per order
            revenue: revenue - (refunded - refundedTax),
            gross_revenue: revenue,
            sales_tax: toInt(row?.[`tax_${k}`]) - refundedTax,
            refunds: refunded,
            refund_count: toInt(refunds?.[`refund_count_${k}`]),
            fully_refunded_orders: toInt(refunds?.[`fully_refunded_${k}`]),
            // Refund rate: of the orders paid in the period, the share refunded at all; and the
            // pre-tax money refunded in the period as a share of pre-tax revenue before refunds
            refunded_orders: refundedOrders,
            refund_rate: orders ? refundedOrders / orders : null,
            revenue_refunded_share: revenue ? (refunded - refundedTax) / revenue : null,
            orders,
            average_order_value: orders ? Math.round(revenue / orders) : null,
            pizzas_sold: toInt(row?.[`pizzas_${k}`]),
            pizzas_offered: pizzasOffered,
            sell_through: pizzasOffered ? soldOfOffered / pizzasOffered : null
        };
    });
}


/**
 * One row per service that started in the range, in date order (data-model.md "Service row").
 * A service later today is listed as upcoming. Built from `stats` (serviceStatsFor).
 */
export function servicesFor(range, ctx, stats) {
    return stats.filter((s) => startsIn(s, range)).map((service) => {
        const offered = toInt(service.inventory_count);
        const sold = toInt(service.pizzas_sold);

        return {
            service_id: service.id,
            start_at: toIso(service.start_at),
            end_at: toIso(service.end_at),
            status: serviceStatus(service, ctx.now),
            revenue: toInt(service.revenue),
            orders: toInt(service.orders),
            pizzas_sold: sold,
            pizzas_offered: offered,
            sell_through: offered > 0 ? sold / offered : null,
            sold_out_after_seconds: service.sold_out_at
                ? Math.max(0, Math.round((new Date(service.sold_out_at) - new Date(service.start_at)) / 1000))
                : null
        };
    });
}


/**
 * The best-selling products in the range (data-model.md "Product row"): grouped by the product
 * id in the item snapshot, so a rename doesn't split a product. Named by the current product
 * title, or the newest snapshot title once the product is gone. Ties go to revenue, then id.
 */
export async function topProductsFor(range, ctx, knex = db) {
    const rows = await paidItems(knex)
        .joinRaw(ITEM_REFUNDS)
        .modify(paidInPeriod, range)
        .groupByRaw(`ci.product->>'id'`)
        .select(
            knex.raw(`ci.product->>'id' as product_id`),
            // Net of item refunds (specs/008-admin-refunds)
            knex.raw('sum(ci.qty - ir.qty)::int as qty'),
            knex.raw(`sum(${ITEM_REVENUE} - ir.amount)::bigint as revenue`),
            knex.raw('max(p.title) as current_title'),
            knex.raw(`(array_agg(ci.product->>'title' order by ci.created_at desc, ci.id desc))[1] as snapshot_title`),
            knex.raw('coalesce(bool_or(pt.slug = ?), false) as is_pizza', [PIZZA_SLUG])
        )
        .orderByRaw('qty desc, revenue desc, product_id asc')
        .limit(TOP_PRODUCTS_LIMIT);

    return rows.map((r) => ({
        product_id: r.product_id,
        title: r.current_title ?? r.snapshot_title ?? '',
        class: r.is_pizza ? 'pizza' : 'other',
        qty: toInt(r.qty),
        revenue: toInt(r.revenue)
    }));
}


/**
 * Carts with items → started checkout → paid (data-model.md "Funnel"), over carts created in the
 * range but not before checkout attempts were recorded, since earlier abandoned attempts left no
 * trace. Each step is a subset of the one before, so a cart that cancelled and then paid counts
 * once at each step.
 */
export async function funnelFor(range, ctx, knex = db) {
    const countedFrom = new Date(Math.max(range.from.getTime(), ctx.trackingSince.getTime()));

    const row = await knex('carts as c')
        .whereNull('c.deleted_at')
        .where('c.created_at', '>=', countedFrom)
        .where('c.created_at', '<', range.to)
        .whereExists(function() {
            this.select(knex.raw('1')).from('cart_items as ci').whereRaw('ci.cart_id = c.id').whereNull('ci.deleted_at');
        })
        .first(
            knex.raw('count(*)::int as with_items'),
            knex.raw('(count(*) filter (where c.checkout_started_at is not null))::int as started_checkout'),
            knex.raw('(count(*) filter (where c.checkout_started_at is not null and c.closed_at is not null))::int as paid')
        );

    return {
        tracking_since: toIso(ctx.trackingSince),
        counted_from: toIso(countedFrom),
        partial: ctx.trackingSince > range.from,
        with_items: toInt(row.with_items),
        started_checkout: toInt(row.started_checkout),
        paid: toInt(row.paid)
    };
}


/**
 * Returning-customer counts by billing email (research R8). A customer is a lower-cased, trimmed
 * email; each paid order is numbered within its customer over the shop's whole history, so an
 * order is a returning customer's when that customer had paid before, at any time. Counts only:
 * no email ever leaves the server (FR-023).
 */
export async function customersFor(range, ctx, knex = db) {
    const keyed = knex('carts as c')
        .whereNotNull('c.closed_at')
        .whereNull('c.deleted_at')
        .select(
            'c.closed_at',
            knex.raw(`nullif(lower(trim(c.billing_email)), '') as customer`),
            knex.raw(`row_number() over (partition by nullif(lower(trim(c.billing_email)), '') order by c.closed_at, c.id) as n`)
        );

    const row = await knex
        .from(keyed.as('k'))
        .where('k.closed_at', '>=', range.from)
        .where('k.closed_at', '<', range.to)
        .first(
            knex.raw('count(distinct k.customer)::int as customers'),
            knex.raw('(count(distinct k.customer) filter (where k.n > 1))::int as returning_customers'),
            knex.raw('(count(*) filter (where k.customer is not null))::int as orders_with_email'),
            knex.raw('(count(*) filter (where k.customer is not null and k.n > 1))::int as orders_from_returning'),
            knex.raw('(count(*) filter (where k.customer is null))::int as anonymous_orders')
        );

    return {
        customers: toInt(row.customers),
        returning_customers: toInt(row.returning_customers),
        orders_with_email: toInt(row.orders_with_email),
        orders_from_returning: toInt(row.orders_from_returning),
        anonymous_orders: toInt(row.anonymous_orders)
    };
}


/**
 * When paid orders arrive (research R9): minutes from the service's start to payment, in fixed
 * buckets (5-minute slots for the first hour, then wider), and the hour of day in the shop's
 * zone. Both always return every bucket, zeros included, in a fixed order.
 */
export async function timingFor(range, ctx, knex = db) {
    const minutes = 'greatest(0, extract(epoch from (c.closed_at - s.start_at)) / 60)';
    const orders = knex('carts as c')
        .leftJoin('service as s', 's.id', 'c.service_id')
        .whereNotNull('c.closed_at')
        .whereNull('c.deleted_at')
        .modify(paidInPeriod, range)
        .select(
            // Orders with no service have no "after opening" bucket
            knex.raw(`case
                when s.id is null then null
                when ${minutes} < 60 then concat((floor(${minutes} / 5) * 5)::int, '-', (floor(${minutes} / 5) * 5 + 5)::int)
                when ${minutes} < 90 then '60-90'
                when ${minutes} < 120 then '90-120'
                else '120+'
            end as bucket`),
            knex.raw('extract(hour from c.closed_at at time zone ?)::int as hour', [ctx.timezone])
        );

    // Both distributions in one statement; grouping(t.bucket) = 1 marks the hour-of-day rows
    const rows = await knex
        .from(orders.as('t'))
        .groupByRaw('grouping sets ((t.bucket), (t.hour))')
        .select(knex.raw('grouping(t.bucket) as by_hour'), 't.bucket', 't.hour', knex.raw('count(*)::int as orders'));

    const bucketCounts = new Map(rows.filter((r) => toInt(r.by_hour) === 0 && r.bucket).map((r) => [r.bucket, toInt(r.orders)]));
    const hourCounts = new Map(rows.filter((r) => toInt(r.by_hour) === 1).map((r) => [toInt(r.hour), toInt(r.orders)]));

    return {
        after_open: AFTER_OPEN_BUCKETS.map((bucket) => ({ bucket, orders: bucketCounts.get(bucket) ?? 0 })),
        hour_of_day: Array.from({ length: 24 }, (_, hour) => ({ hour, orders: hourCounts.get(hour) ?? 0 }))
    };
}


/**
 * The latest paid orders, whatever the range, for the dashboard's "recent orders" list
 * (data-model.md "Recent order"). Only what the list shows: no billing details (FR-023).
 */
export async function recentOrdersFor(range, ctx, knex = db) {
    const rows = await knex('carts as c')
        .joinRaw(`left join lateral (
            select coalesce(sum(ci.qty), 0)::int as item_count, coalesce(sum(${ITEM_REVENUE}), 0)::bigint as revenue
            from cart_items ci where ci.cart_id = c.id and ci.deleted_at is null
        ) t on true`)
        .whereNotNull('c.closed_at')
        .whereNull('c.deleted_at')
        .orderBy([{ column: 'c.closed_at', order: 'desc' }, { column: 'c.id', order: 'desc' }])
        .limit(RECENT_ORDERS_LIMIT)
        .select('c.id', 'c.pickup_code', 'c.closed_at', 't.item_count', 't.revenue');

    return rows.map((c) => ({
        id: c.id,
        pickup_code: c.pickup_code,
        closed_at: toIso(c.closed_at),
        item_count: toInt(c.item_count),
        revenue: toInt(c.revenue)
    }));
}


/**
 * @param {{ rangeKey: '30d'|'90d'|'all', tenantId: string, now?: Date }} args
 * @param {import('knex').Knex} knex the request's tenant transaction
 */
export async function buildDashboardReport({ rangeKey, tenantId, now = new Date() }, knex = db) {
    // RLS scopes `tenants` to the request's tenant like every other table here
    // (20261211130000_tenants_row_isolation.js); the id filter keeps the intent explicit. The
    // same statement finds where "all time" starts: the first paid order or first service,
    // whichever is earlier.
    const tenant = await knex('tenants')
        .where({ id: tenantId })
        .first(
            'timezone',
            'checkout_tracking_since',
            knex.raw(`least(
                (select min(c.closed_at) from carts c where c.closed_at is not null and c.deleted_at is null),
                (select min(s.start_at) from service s)
            ) as first_activity_at`)
        );

    if (!tenant) {
        throw new Error(`No tenant ${tenantId} for the dashboard report`);
    }

    const range = resolveRange({
        key: rangeKey,
        timezone: tenant.timezone,
        now,
        firstActivityAt: tenant.first_activity_at ? new Date(tenant.first_activity_at) : null
    });

    const ctx = {
        now,
        timezone: range.timezone,
        trackingSince: tenant.checkout_tracking_since ? new Date(tenant.checkout_tracking_since) : now
    };

    const periods = range.previous ? [range, range.previous] : [range];
    const stats = await serviceStatsFor({ from: range.previous?.from ?? range.from, to: range.to }, ctx, knex);
    const [current, previous = null] = await kpisFor(periods, ctx, stats, knex);
    const services = servicesFor(range, ctx, stats);
    const topProducts = await topProductsFor(range, ctx, knex);
    const funnel = await funnelFor(range, ctx, knex);
    const customers = await customersFor(range, ctx, knex);
    const timing = await timingFor(range, ctx, knex);
    const recentOrders = await recentOrdersFor(range, ctx, knex);

    return {
        range: {
            key: range.key,
            from: toIso(range.from),
            to: toIso(range.to),
            previous: range.previous ? { from: toIso(range.previous.from), to: toIso(range.previous.to) } : null
        },
        timezone: range.timezone,
        generated_at: toIso(now),
        kpis: { current, previous },
        services,
        top_products: topProducts,
        funnel,
        customers,
        timing,
        recent_orders: recentOrders
    };
}
