// "We're open" alerts by text, replacing the email list (selloutPizza/specs/012-sms-opening-alerts).
//
// - sms_subscribers: one row per phone per tenant. A signup starts 'pending' and only becomes
//   'active' once the customer replies YES to the confirmation text; STOP makes it 'opted_out'.
//   consent_text / consented_at / ip / user_agent record what they agreed to, and confirmed_at
//   when. Same tenant_isolation RLS block as push_subscriptions.
// - sms_subscriber_reply(): a narrow SECURITY DEFINER bypass for Twilio's reply webhook, which
//   has no tenant context (like unsubscribe_by_token did for email). It only ever changes the
//   status of rows for the one phone that replied, and returns the shops whose rows it changed.
//   STOP applies to every shop: Twilio blocks the whole sender number for that phone anyway.
// - notification_sends: recipient_count (emails) is replaced by sms_count.
// - email_subscribers and unsubscribe_by_token() are dropped: email opening alerts are gone,
//   with no migration of the old list (a decision, not an oversight).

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
    await knex.schema.createTable('sms_subscribers', (t) => {
        t.uuid('id').primary().defaultTo(knex.raw('uuid_generate_v4()'));
        t.uuid('tenant_id').notNullable().references('id').inTable('tenants');
        // E.164, e.g. +15555550123 (SmsService.normalizePhone)
        t.string('phone', 20).notNullable();
        t.enu('status', ['pending', 'active', 'opted_out'], { useNative: true, enumName: 'sms_subscriber_status' }).notNullable().defaultTo('pending');
        // Where they signed up: the storefront form or the order-complete button
        t.enu('source', ['form', 'order'], { useNative: true, enumName: 'sms_subscriber_source' }).notNullable();
        t.text('consent_text').notNullable();
        t.timestamp('consented_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
        t.string('ip', 64).nullable();
        t.string('user_agent', 512).nullable();
        // The confirmation text, so a signup can't be used to flood someone's phone
        t.timestamp('confirmation_sent_at', { useTz: true }).nullable();
        t.timestamp('confirmed_at', { useTz: true }).nullable();
        t.timestamp('opted_out_at', { useTz: true }).nullable();
        t.timestamp('last_sent_at', { useTz: true }).nullable();
        t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
        t.timestamp('updated_at', { useTz: true }).nullable();
        t.unique(['tenant_id', 'phone']);
        // The reply webhook's only lookup key
        t.index(['phone'], 'sms_subscribers_phone_idx');
    });

    await knex.raw('ALTER TABLE sms_subscribers ENABLE ROW LEVEL SECURITY');
    await knex.raw('ALTER TABLE sms_subscribers FORCE ROW LEVEL SECURITY');
    await knex.raw(`
        CREATE POLICY tenant_isolation ON sms_subscribers
        USING (tenant_id = app_current_tenant_id())
        WITH CHECK (tenant_id = app_current_tenant_id())
    `);
    await knex.raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON sms_subscribers TO ${APP_ROLE}`);

    // p_action: 'confirm' (YES), 'stop' (STOP and friends) or 'start' (START: back on, but
    // only rows that had confirmed before). Returns the names of the shops it changed.
    // plpgsql, not sql: a SQL-language set-returning function with a data-modifying CTE fails
    // with "AfterTriggerSaveEvent() called outside of query" when called in FROM.
    await knex.raw(`
        CREATE FUNCTION sms_subscriber_reply(p_phone text, p_action text) RETURNS SETOF text
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
        BEGIN
            RETURN QUERY
            WITH updated AS (
                UPDATE sms_subscribers s
                SET status = CASE WHEN p_action = 'stop' THEN 'opted_out'::sms_subscriber_status ELSE 'active'::sms_subscriber_status END,
                    confirmed_at = CASE WHEN p_action = 'confirm' THEN now() ELSE s.confirmed_at END,
                    opted_out_at = CASE WHEN p_action = 'stop' THEN now() ELSE s.opted_out_at END,
                    updated_at = now()
                WHERE s.phone = p_phone
                  AND (
                      (p_action = 'confirm' AND s.status = 'pending')
                      OR (p_action = 'stop' AND s.status <> 'opted_out')
                      OR (p_action = 'start' AND s.status = 'opted_out' AND s.confirmed_at IS NOT NULL)
                  )
                RETURNING s.tenant_id
            )
            SELECT t.name::text FROM updated u JOIN tenants t ON t.id = u.tenant_id ORDER BY 1;
        END;
        $$
    `);
    await knex.raw(`REVOKE ALL ON FUNCTION sms_subscriber_reply(text, text) FROM PUBLIC`);
    await knex.raw(`GRANT EXECUTE ON FUNCTION sms_subscriber_reply(text, text) TO ${APP_ROLE}`);

    await knex.schema.alterTable('notification_sends', (t) => {
        t.integer('sms_count').notNullable().defaultTo(0);
    });
    await knex.schema.alterTable('notification_sends', (t) => {
        t.dropColumn('recipient_count');
    });

    await knex.raw('DROP FUNCTION IF EXISTS unsubscribe_by_token(uuid)');
    await knex.raw(`REVOKE SELECT, INSERT, UPDATE, DELETE ON email_subscribers FROM ${APP_ROLE}`);
    await knex.schema.dropTable('email_subscribers');
}

/**
 * Restores the empty email list's shape, not its rows: they're gone.
 *
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function down(knex) {
    await knex.schema.createTable('email_subscribers', (t) => {
        t.uuid('id').primary().unique().defaultTo(knex.raw('uuid_generate_v4()'));
        t.uuid('tenant_id').notNullable().references('id').inTable('tenants');
        t.string('email').notNullable();
        t.enu('status', ['subscribed', 'unsubscribed']).notNullable().defaultTo('subscribed');
        t.uuid('unsubscribe_token').notNullable().defaultTo(knex.raw('uuid_generate_v4()'));
        t.timestamp('subscribed_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
        t.timestamp('unsubscribed_at', { useTz: true }).nullable();
        t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
        t.timestamp('updated_at', { useTz: true }).nullable();
    });
    await knex.raw('CREATE UNIQUE INDEX email_subscribers_tenant_email_unique ON email_subscribers (tenant_id, lower(email))');
    await knex.raw('CREATE INDEX email_subscribers_unsubscribe_token_idx ON email_subscribers (unsubscribe_token)');
    await knex.raw('ALTER TABLE email_subscribers ENABLE ROW LEVEL SECURITY');
    await knex.raw('ALTER TABLE email_subscribers FORCE ROW LEVEL SECURITY');
    await knex.raw(`
        CREATE POLICY tenant_isolation ON email_subscribers
        USING (tenant_id = app_current_tenant_id())
        WITH CHECK (tenant_id = app_current_tenant_id())
    `);
    await knex.raw(`GRANT SELECT, INSERT, UPDATE, DELETE ON email_subscribers TO ${APP_ROLE}`);
    await knex.raw(`
        CREATE FUNCTION unsubscribe_by_token(p_token uuid) RETURNS boolean
        LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
            WITH updated AS (
                UPDATE email_subscribers
                SET status = 'unsubscribed', unsubscribed_at = now()
                WHERE unsubscribe_token = p_token AND status = 'subscribed'
                RETURNING true
            )
            SELECT COALESCE((SELECT true FROM updated LIMIT 1), false);
        $$
    `);
    await knex.raw(`GRANT EXECUTE ON FUNCTION unsubscribe_by_token(uuid) TO ${APP_ROLE}`);

    await knex.schema.alterTable('notification_sends', (t) => {
        t.integer('recipient_count').notNullable().defaultTo(0);
        t.dropColumn('sms_count');
    });

    await knex.raw('DROP FUNCTION IF EXISTS sms_subscriber_reply(text, text)');
    await knex.raw(`REVOKE SELECT, INSERT, UPDATE, DELETE ON sms_subscribers FROM ${APP_ROLE}`);
    await knex.schema.dropTableIfExists('sms_subscribers');
    await knex.raw('DROP TYPE IF EXISTS sms_subscriber_status');
    await knex.raw('DROP TYPE IF EXISTS sms_subscriber_source');
}
