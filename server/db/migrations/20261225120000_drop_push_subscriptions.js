// Web Push "we're open" alerts are gone: texts are the only channel (smsSubscribers plugin). Drops
// push_subscriptions and notification_sends.push_count, from 20261218120000_push_subscriptions.js.
// The saved browser subscriptions are dropped with no farewell push (a decision, not an
// oversight), as the email list was in 20261223120000_sms_subscribers.js.

// SUPABASE_APP_DB_USER is "<role>.<project-ref>" via Supavisor (see 20251106123100_multi_tenant_foundation.js) — strip the suffix for SQL.
const APP_ROLE = (process.env.SUPABASE_APP_DB_USER || process.env.DB_APPUSER || 'appuser').split('.')[0];

if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(APP_ROLE)) {
    throw new Error(`DB_APPUSER "${APP_ROLE}" is not a safe SQL identifier`);
}

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function up(knex) {
    await knex.schema.alterTable('notification_sends', (t) => {
        t.dropColumn('push_count');
    });

    await knex.raw(`REVOKE SELECT, INSERT, UPDATE, DELETE ON push_subscriptions FROM ${APP_ROLE}`);
    await knex.schema.dropTable('push_subscriptions');
}

/**
 * Restores the empty table's shape, not its rows: they're gone.
 *
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function down(knex) {
    await knex.schema.createTable('push_subscriptions', (t) => {
        t.uuid('id').primary().defaultTo(knex.raw('uuid_generate_v4()'));
        t.uuid('tenant_id').notNullable().references('id').inTable('tenants');
        t.text('endpoint').notNullable();
        t.string('p256dh', 255).notNullable();
        t.string('auth', 255).notNullable();
        t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
        t.timestamp('updated_at', { useTz: true }).nullable();
        t.timestamp('last_sent_at', { useTz: true }).nullable();
        t.unique(['tenant_id', 'endpoint']);
    });

    await knex.raw('ALTER TABLE push_subscriptions ENABLE ROW LEVEL SECURITY');
    await knex.raw('ALTER TABLE push_subscriptions FORCE ROW LEVEL SECURITY');
    await knex.raw(`
        CREATE POLICY tenant_isolation ON push_subscriptions
        USING (tenant_id = app_current_tenant_id())
        WITH CHECK (tenant_id = app_current_tenant_id())
    `);
    await knex.raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON push_subscriptions TO ${APP_ROLE}`);

    await knex.schema.alterTable('notification_sends', (t) => {
        t.integer('push_count').notNullable().defaultTo(0);
    });
}
