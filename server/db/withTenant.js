import db from './knex.js';

/**
 * Runs `fn(trx)` in a transaction scoped to one tenant, the same way a request transaction is
 * (serverExtensions onPreHandler): RLS then shows only that tenant's rows, `tenants` included.
 * For the few reads that happen before a request has its own transaction, such as resolving an
 * admin's tenant name or checking an impersonation target. Never read tenant data on the bare
 * connection: with no tenant set, RLS returns nothing.
 */
export function withTenant(tenantId, fn, knex = db) {
    return knex.transaction(async (trx) => {
        // set_config() takes a bind parameter where SET LOCAL can't; `true` scopes it to this transaction
        await trx.raw('SELECT set_config(?, ?, true)', ['app.current_tenant_id', tenantId]);
        return fn(trx);
    });
}
