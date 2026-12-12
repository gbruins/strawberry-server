// Tenant isolation for the `tenants` table itself.
//
// 20251106123100_multi_tenant_foundation.js gave `tenants` the same open SELECT policy as the
// control-plane lookup tables (`app_select ... USING (true)`), so any tenant's connection could
// read every shop's row, and a query that forgot `where id = ?` silently got another shop's
// settings (found building the admin dashboard, selloutPizza/specs/007-admin-dashboard). Unlike
// `admin_users` and `tenant_api_keys`, `tenants` is never needed to *discover* a tenant: every
// read either runs in a request transaction after `app.current_tenant_id` is set, or is moved
// into one (server/db/withTenant.js). So the app role now sees only its own tenant's row, and
// none at all when no tenant is set.
//
// FORCE matches every tenant-scoped table: the policy applies to the table owner too, and only
// a role with BYPASSRLS (migrations, scripts, test fixtures on the owner connection) sees all
// rows. The address-update policy (20261102120400_tenant_address_write.js) is unchanged.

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
    await knex.raw('DROP POLICY IF EXISTS app_select ON tenants');
    await knex.raw(`
        CREATE POLICY tenant_self_select ON tenants
        FOR SELECT TO ${APP_ROLE}
        USING (id = app_current_tenant_id())
    `);
    await knex.raw('ALTER TABLE tenants FORCE ROW LEVEL SECURITY');
}

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function down(knex) {
    await knex.raw('ALTER TABLE tenants NO FORCE ROW LEVEL SECURITY');
    await knex.raw('DROP POLICY IF EXISTS tenant_self_select ON tenants');
    await knex.raw(`
        CREATE POLICY app_select ON tenants
        FOR SELECT TO ${APP_ROLE}
        USING (true)
    `);
}
