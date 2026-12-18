// Web Push "we're open" alerts (selloutPizza PWA): one row per browser/device that allowed
// notifications on a tenant's storefront. Same tenant_isolation RLS block as email_subscribers
// (20251106123200_email_subscribers.js). notification_sends gains push_count so the admin's
// audit row records both channels of one "Notify subscribers" action.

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
    await knex.schema.createTable('push_subscriptions', (t) => {
        t.uuid('id').primary().defaultTo(knex.raw('uuid_generate_v4()'));
        t.uuid('tenant_id').notNullable().references('id').inTable('tenants');
        // The push service URL. It identifies the subscription, so it is the upsert key.
        t.text('endpoint').notNullable();
        // The browser's encryption keys (PushSubscription.toJSON().keys)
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

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function down(knex) {
    await knex.schema.alterTable('notification_sends', (t) => {
        t.dropColumn('push_count');
    });

    await knex.raw(`REVOKE SELECT, INSERT, UPDATE, DELETE ON push_subscriptions FROM ${APP_ROLE}`);
    await knex.schema.dropTableIfExists('push_subscriptions');
}
