// Wait estimate after ordering (selloutPizza/specs/009-wait-estimate): how fast the kitchen
// turns out pizzas, set by the owner in strawberry-admin and read by QueueEstimate.js.
//
// - tenants.minutes_per_batch: how long one bake takes, start to ready.
// - tenants.oven_capacity: how many pizzas bake at once.
//
// Owners update them from the admin, like the address columns, so the narrow column-level
// GRANT from 20261102120400_tenant_address_write.js is extended to these two (its
// tenant_self_address_update policy already limits writes to the owner's own row).
// tenants already has a table-level SELECT grant, so no read change.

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
    await knex.schema.alterTable('tenants', (t) => {
        t.integer('minutes_per_batch').notNullable().defaultTo(6);
        t.integer('oven_capacity').notNullable().defaultTo(1);
    });

    await knex.raw(`
        ALTER TABLE tenants
            ADD CONSTRAINT tenants_minutes_per_batch_range CHECK (minutes_per_batch BETWEEN 1 AND 120),
            ADD CONSTRAINT tenants_oven_capacity_range CHECK (oven_capacity BETWEEN 1 AND 50)
    `);

    await knex.raw(`GRANT UPDATE (minutes_per_batch, oven_capacity) ON tenants TO ${APP_ROLE}`);
}

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function down(knex) {
    await knex.raw(`REVOKE UPDATE (minutes_per_batch, oven_capacity) ON tenants FROM ${APP_ROLE}`);

    await knex.schema.alterTable('tenants', (t) => {
        t.dropColumn('oven_capacity');
        t.dropColumn('minutes_per_batch');
    });
}
