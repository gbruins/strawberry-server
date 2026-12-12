// Close the tenant-lookup tables to direct reads (step 2 of 2).
//
// Step 1 (20261211140000_lookup_tables_definer_functions.js) routed every pre-tenant lookup
// through narrow SECURITY DEFINER functions. Ship this only once that code is live: Render runs
// migrations before the new code takes over, and older code reads these tables directly.
//
// - admin_users, tenant_api_keys: RLS stays enabled with no policy for the app role (default
//   deny) and the SELECT grant goes too.
// - kitchen_stations: only the open app_select policy goes; tenant_isolation remains, so owners
//   still manage their own stations in a request transaction.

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
    for (const table of ['admin_users', 'tenant_api_keys']) {
        await knex.raw(`DROP POLICY IF EXISTS app_select ON ${table}`);
        await knex.raw(`REVOKE SELECT ON ${table} FROM ${APP_ROLE}`);
    }

    await knex.raw('DROP POLICY IF EXISTS app_select ON kitchen_stations');
}

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function down(knex) {
    await knex.raw(`
        CREATE POLICY app_select ON kitchen_stations
        FOR SELECT TO ${APP_ROLE}
        USING (true)
    `);

    for (const table of ['admin_users', 'tenant_api_keys']) {
        await knex.raw(`GRANT SELECT ON ${table} TO ${APP_ROLE}`);
        await knex.raw(`
            CREATE POLICY app_select ON ${table}
            FOR SELECT TO ${APP_ROLE}
            USING (true)
        `);
    }
}
