// Refunds from the admin (selloutPizza/specs/008-admin-refunds, data-model.md).
//
// - refunds / refund_items: each refund of a paid order (made in the admin or reported by
//   Stripe), its tax split, and which items and quantities it covered. Tenant-scoped like every
//   other tenant table: ENABLE + FORCE RLS with tenant_isolation, grants to the app role.
// - carts.paid_total / paid_subtotal: what the customer actually paid (session.amount_total and
//   amount_subtotal), the refund cap. carts.refunded_total / refund_state: kept in the same
//   transaction as every refund change, so lists and the kitchen board filter cheaply.
// - cart_items.charged_unit_amount: the unit price Stripe charged, recorded at checkout (the
//   snapshot base_price can be stale, research R1). cart_items.restocked_qty: pizzas returned to
//   stock by a refund; every sold-pizza count uses qty - restocked_qty.
// - app_payment_intent_cart(): the webhook's lookup from a Stripe payment intent to its cart and
//   tenant before tenant context exists, the same narrow SECURITY DEFINER pattern as the
//   app_auth_* functions, executable by the app role only.

// SUPABASE_APP_DB_USER is "<role>.<project-ref>" via Supavisor (see 20251106123100_multi_tenant_foundation.js) — strip the suffix for SQL.
const APP_ROLE = (process.env.SUPABASE_APP_DB_USER || process.env.DB_APPUSER || 'appuser').split('.')[0];
if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(APP_ROLE)) {
    throw new Error(`DB_APPUSER "${APP_ROLE}" is not a safe SQL identifier`);
}

async function tenantIsolate(knex, table) {
    await knex.raw(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
    await knex.raw(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
    await knex.raw(`
        CREATE POLICY tenant_isolation ON ${table}
        USING (tenant_id = app_current_tenant_id())
        WITH CHECK (tenant_id = app_current_tenant_id())
    `);
    await knex.raw(`GRANT SELECT, INSERT, UPDATE ON ${table} TO ${APP_ROLE}`);
}

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function up(knex) {
    await knex.schema.createTable('refunds', (t) => {
        t.uuid('id').primary().defaultTo(knex.raw('uuid_generate_v4()'));
        t.uuid('tenant_id').notNullable().references('id').inTable('tenants');
        t.uuid('cart_id').notNullable().references('id').inTable('carts');
        t.enu('kind', ['full', 'items', 'custom', 'stripe']).notNullable();
        t.enu('source', ['admin', 'stripe']).notNullable();
        t.integer('amount').notNullable();
        t.integer('tax').notNullable().defaultTo(0);
        t.enu('status', ['pending', 'succeeded', 'failed', 'canceled']).notNullable();
        t.text('reason').nullable();
        t.boolean('restocked').notNullable().defaultTo(false);
        t.uuid('created_by').nullable();
        t.text('created_by_email').nullable();
        t.uuid('request_id').nullable();
        t.text('stripe_refund_id').nullable().unique();
        t.enu('email_status', ['sent', 'skipped', 'failed']).nullable();
        t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
        t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
        t.unique(['tenant_id', 'request_id'], { indexName: 'refunds_tenant_request_unique' });
        t.index(['tenant_id', 'cart_id'], 'refunds_tenant_cart_idx');
        t.index(['tenant_id', 'created_at'], 'refunds_tenant_created_at_idx');
    });
    await knex.raw('ALTER TABLE refunds ADD CONSTRAINT refunds_amount_positive CHECK (amount > 0)');
    await knex.raw('ALTER TABLE refunds ADD CONSTRAINT refunds_tax_within_amount CHECK (tax >= 0 AND tax <= amount)');
    await tenantIsolate(knex, 'refunds');

    await knex.schema.createTable('refund_items', (t) => {
        t.uuid('id').primary().defaultTo(knex.raw('uuid_generate_v4()'));
        t.uuid('tenant_id').notNullable().references('id').inTable('tenants');
        t.uuid('refund_id').notNullable().references('id').inTable('refunds').onDelete('CASCADE');
        t.uuid('cart_item_id').notNullable().references('id').inTable('cart_items');
        t.integer('qty').notNullable();
        t.integer('amount').notNullable().defaultTo(0);
        t.integer('tax').notNullable().defaultTo(0);
        t.index(['refund_id'], 'refund_items_refund_idx');
        t.index(['cart_item_id'], 'refund_items_cart_item_idx');
    });
    await knex.raw('ALTER TABLE refund_items ADD CONSTRAINT refund_items_qty_positive CHECK (qty > 0)');
    await knex.raw('ALTER TABLE refund_items ADD CONSTRAINT refund_items_amounts_non_negative CHECK (amount >= 0 AND tax >= 0)');
    await tenantIsolate(knex, 'refund_items');

    await knex.schema.alterTable('carts', (t) => {
        t.integer('paid_total').nullable();
        t.integer('paid_subtotal').nullable();
        t.integer('refunded_total').notNullable().defaultTo(0);
        t.text('refund_state').nullable();
    });
    await knex.raw(`ALTER TABLE carts ADD CONSTRAINT carts_refund_state_valid CHECK (refund_state IN ('partial', 'full'))`);

    await knex.schema.alterTable('cart_items', (t) => {
        t.integer('charged_unit_amount').nullable();
        t.integer('restocked_qty').notNullable().defaultTo(0);
    });
    await knex.raw('ALTER TABLE cart_items ADD CONSTRAINT cart_items_restocked_within_qty CHECK (restocked_qty >= 0 AND restocked_qty <= qty)');

    await knex.raw(`
        CREATE FUNCTION app_payment_intent_cart(p_payment_intent text)
        RETURNS TABLE (cart_id uuid, tenant_id uuid)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
            SELECT c.id, c.tenant_id
            FROM carts c
            WHERE c.stripe_payment_intent_id = p_payment_intent
            LIMIT 1
        $$
    `);
    await knex.raw('REVOKE ALL ON FUNCTION app_payment_intent_cart(text) FROM PUBLIC');
    await knex.raw(`
        DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
                EXECUTE 'REVOKE ALL ON FUNCTION app_payment_intent_cart(text) FROM anon';
            END IF;
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
                EXECUTE 'REVOKE ALL ON FUNCTION app_payment_intent_cart(text) FROM authenticated';
            END IF;
        END $$
    `);
    await knex.raw(`GRANT EXECUTE ON FUNCTION app_payment_intent_cart(text) TO ${APP_ROLE}`);
}

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function down(knex) {
    await knex.raw('DROP FUNCTION IF EXISTS app_payment_intent_cart(text)');

    await knex.raw('ALTER TABLE cart_items DROP CONSTRAINT IF EXISTS cart_items_restocked_within_qty');
    await knex.schema.alterTable('cart_items', (t) => {
        t.dropColumn('restocked_qty');
        t.dropColumn('charged_unit_amount');
    });

    await knex.raw('ALTER TABLE carts DROP CONSTRAINT IF EXISTS carts_refund_state_valid');
    await knex.schema.alterTable('carts', (t) => {
        t.dropColumn('refund_state');
        t.dropColumn('refunded_total');
        t.dropColumn('paid_subtotal');
        t.dropColumn('paid_total');
    });

    await knex.schema.dropTableIfExists('refund_items');
    await knex.schema.dropTableIfExists('refunds');
}
