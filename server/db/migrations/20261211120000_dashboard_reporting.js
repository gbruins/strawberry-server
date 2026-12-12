// Admin dashboard reporting (selloutPizza/specs/007-admin-dashboard).
//
// - carts.checkout_started_at: the first time a cart opened Stripe checkout. Set once in
//   CheckoutService.createCheckoutForCart and never cleared, so a cancelled or expired attempt
//   still counts in the dashboard's checkout funnel (clearSession nulls stripe_order_id).
//   Already-paid carts are backfilled from closed_at: paying means checkout was started.
// - tenants.checkout_tracking_since: when this shop started recording checkout attempts. The
//   funnel only counts carts created on or after it, since earlier abandoned attempts left no
//   trace. Existing shops get this migration's time; new shops their creation time.
// - Indexes for the report's range scans: carts and cart_items were indexed on id only.
//
// carts and tenants already have table-level grants to the app role and RLS policies
// (20251106123100_multi_tenant_foundation.js); new columns are covered, so no policy change.

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function up(knex) {
    await knex.schema.alterTable('carts', (t) => {
        t.timestamp('checkout_started_at', { useTz: true }).nullable();
        t.index(['tenant_id', 'closed_at'], 'carts_tenant_closed_at_idx');
        t.index(['tenant_id', 'created_at'], 'carts_tenant_created_at_idx');
        t.index(['service_id'], 'carts_service_id_idx');
    });

    await knex.schema.alterTable('cart_items', (t) => {
        t.index(['cart_id'], 'cart_items_cart_id_idx');
    });

    // Not null with a default, so existing rows get now(): the moment recording began
    await knex.schema.alterTable('tenants', (t) => {
        t.timestamp('checkout_tracking_since', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    });

    await knex('carts')
        .whereNotNull('closed_at')
        .whereNull('checkout_started_at')
        .update({ checkout_started_at: knex.ref('closed_at') });
}

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function down(knex) {
    await knex.schema.alterTable('tenants', (t) => {
        t.dropColumn('checkout_tracking_since');
    });

    await knex.schema.alterTable('cart_items', (t) => {
        t.dropIndex(['cart_id'], 'cart_items_cart_id_idx');
    });

    await knex.schema.alterTable('carts', (t) => {
        t.dropIndex(['service_id'], 'carts_service_id_idx');
        t.dropIndex(['tenant_id', 'created_at'], 'carts_tenant_created_at_idx');
        t.dropIndex(['tenant_id', 'closed_at'], 'carts_tenant_closed_at_idx');
        t.dropColumn('checkout_started_at');
    });
}
