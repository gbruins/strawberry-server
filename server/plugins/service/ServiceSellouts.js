import db from '../../db/knex.js';
import { paidPizzaRunningTotals } from './ServiceStock.js';

export const DEFAULT_SELLOUT_LIMIT = 4;

const toIso = (v) => (v ? new Date(v).toISOString() : null);

/**
 * The tenant's fastest sell-outs (storefront "Fastest sellouts" leaderboard): services whose
 * pizzas were all paid for, ranked by the time from opening to the last pizza being paid.
 * Derived from paid carts, so nothing extra is stored. RLS scopes every table to the tenant.
 */
export async function listFastestSellouts({ limit = DEFAULT_SELLOUT_LIMIT } = {}, knex = db) {
    const rows = await knex
        .with('paid', paidPizzaRunningTotals(knex))
        .from('service as s')
        .join('paid', function() {
            this.on('paid.service_id', '=', 's.id').andOn('paid.total', '>=', 's.inventory_count');
        })
        .where('s.inventory_count', '>', 0)
        .whereNotNull('s.start_at')
        .groupBy('s.id', 's.start_at')
        .select('s.id as service_id', 's.start_at', knex.raw('min(paid.closed_at) as sold_out_at'))
        .orderByRaw('min(paid.closed_at) - s.start_at asc')
        .limit(limit);

    return rows.map((r) => ({
        service_id: r.service_id,
        start_at: toIso(r.start_at),
        sold_out_after_seconds: Math.max(0, Math.round((new Date(r.sold_out_at) - new Date(r.start_at)) / 1000))
    }));
}
