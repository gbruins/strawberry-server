// Order alerts by text (selloutPizza/specs/010-sms-order-alerts). The customer now hears when
// their order goes in the oven, as well as when it's ready, by text with email as the fallback.
//
// - carts.kitchen_oven_alert_sent_at: the send-once guard for the "in the oven" alert, claimed
//   with a conditional UPDATE ... WHERE ... IS NULL like the ready alert.
// - carts.kitchen_ready_email_sent_at is renamed kitchen_ready_alert_sent_at: it now guards
//   the ready alert whichever channel sends it.
//
// carts already has table-level grants and RLS; new columns are covered.

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function up(knex) {
    await knex.schema.alterTable('carts', (t) => {
        t.timestamp('kitchen_oven_alert_sent_at', { useTz: true }).nullable();
        t.renameColumn('kitchen_ready_email_sent_at', 'kitchen_ready_alert_sent_at');
    });
}

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function down(knex) {
    await knex.schema.alterTable('carts', (t) => {
        t.renameColumn('kitchen_ready_alert_sent_at', 'kitchen_ready_email_sent_at');
        t.dropColumn('kitchen_oven_alert_sent_at');
    });
}
