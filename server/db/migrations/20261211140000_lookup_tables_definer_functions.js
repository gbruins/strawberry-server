// Lookup functions for the tables a request uses to find its tenant (step 1 of 2).
//
// A request has to find its tenant before tenant context exists: the admin's Supabase user id
// (admin_users), the storefront's API key (tenant_api_keys), a kitchen station's code or session
// token (kitchen_stations). Those tables have an open SELECT policy (`app_select ... USING
// (true)`), so any connection can read every shop's admin mappings, API key hashes and station
// PIN and session hashes. This migration adds one SECURITY DEFINER function per lookup, the same
// pattern as get_cart_tenant_id: each takes the exact key, returns at most one row with only the
// columns its caller needs, and runs with the owner's rights. The app now uses only these.
//
// Step 2 (20261211150000_lookup_tables_close_reads.js) closes the tables to direct reads. It
// ships in a later release: Render runs migrations before the new code is live, and code from
// before this change reads the tables directly, so closing them in the same deploy would fail
// every login and storefront request until the new code took over.
//
// Postgres lets every role run new functions, and Supabase's API exposes public-schema functions
// to anon/authenticated, so EXECUTE is revoked from everyone but the app role, including on
// get_cart_tenant_id, which never had that restriction.

// SUPABASE_APP_DB_USER is "<role>.<project-ref>" via Supavisor (see 20251106123100_multi_tenant_foundation.js) — strip the suffix for SQL.
const APP_ROLE = (process.env.SUPABASE_APP_DB_USER || process.env.DB_APPUSER || 'appuser').split('.')[0];
if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(APP_ROLE)) {
    throw new Error(`DB_APPUSER "${APP_ROLE}" is not a safe SQL identifier`);
}

const FUNCTIONS = {
    'app_auth_admin_user(uuid)': `
        CREATE FUNCTION app_auth_admin_user(p_user_id uuid)
        RETURNS TABLE (tenant_id uuid, role text, is_platform_staff boolean)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
            SELECT a.tenant_id, a.role::text, a.is_platform_staff
            FROM admin_users a
            WHERE a.id = p_user_id
        $$`,

    'app_auth_api_key(text)': `
        CREATE FUNCTION app_auth_api_key(p_lookup_hash text)
        RETURNS TABLE (tenant_id uuid, key_hash text)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
            SELECT k.tenant_id, k.key_hash::text
            FROM tenant_api_keys k
            WHERE k.lookup_hash = p_lookup_hash AND k.revoked_at IS NULL
            LIMIT 1
        $$`,

    'app_auth_kitchen_station(text)': `
        CREATE FUNCTION app_auth_kitchen_station(p_station_code text)
        RETURNS TABLE (id uuid, tenant_id uuid, name text, pin_hash text)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
            SELECT s.id, s.tenant_id, s.name::text, s.pin_hash::text
            FROM kitchen_stations s
            WHERE s.station_code = p_station_code AND s.revoked_at IS NULL
        $$`,

    'app_auth_kitchen_session(text)': `
        CREATE FUNCTION app_auth_kitchen_session(p_token_hash text)
        RETURNS TABLE (id uuid, tenant_id uuid, name text)
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
            SELECT s.id, s.tenant_id, s.name::text
            FROM kitchen_stations s
            WHERE s.session_token_hash = p_token_hash
              AND s.revoked_at IS NULL
              AND s.session_expires_at > now()
            LIMIT 1
        $$`
};

/** EXECUTE for the app role only: not PUBLIC, and not Supabase's API roles where they exist. */
async function restrictExecute(knex, signature) {
    await knex.raw(`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC`);
    await knex.raw(`
        DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
                EXECUTE 'REVOKE ALL ON FUNCTION ${signature} FROM anon';
            END IF;
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
                EXECUTE 'REVOKE ALL ON FUNCTION ${signature} FROM authenticated';
            END IF;
        END $$
    `);
    await knex.raw(`GRANT EXECUTE ON FUNCTION ${signature} TO ${APP_ROLE}`);
}

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function up(knex) {
    for (const [signature, sql] of Object.entries(FUNCTIONS)) {
        await knex.raw(sql);
        await restrictExecute(knex, signature);
    }

    await restrictExecute(knex, 'get_cart_tenant_id(uuid)');
}

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function down(knex) {
    await knex.raw('GRANT EXECUTE ON FUNCTION get_cart_tenant_id(uuid) TO PUBLIC');

    for (const signature of Object.keys(FUNCTIONS)) {
        await knex.raw(`DROP FUNCTION IF EXISTS ${signature}`);
    }
}
