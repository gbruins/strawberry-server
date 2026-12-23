// Text delivery reports and START as a confirmation (smsSubscribers plugin):
// - 'blocked' (new): Twilio reported error 21610 for a text to this phone, i.e. it replied STOP at
//   some point and Twilio drops everything sent to it until it texts START. Confirmed rows become
//   opted_out, so the admin list and "Notify subscribers" stop counting a number that can't be
//   reached. Pending rows stay pending: they aren't texted anyway, and START confirms them.
// - 'start': now also confirms a pending signup. The site tells a customer whose "Reply YES" text
//   never came to text START instead; that is their own opt-in, on top of the consent recorded at
//   signup, and Twilio answers it with the same "You're in!" message.
// Everything else is as in 20261223120000_sms_subscribers.js.

const replyFunction = (startCondition, blockedCondition) => `
    CREATE OR REPLACE FUNCTION sms_subscriber_reply(p_phone text, p_action text) RETURNS SETOF text
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
    BEGIN
        RETURN QUERY
        WITH updated AS (
            UPDATE sms_subscribers s
            SET status = CASE WHEN p_action IN ('stop', 'blocked') THEN 'opted_out'::sms_subscriber_status ELSE 'active'::sms_subscriber_status END,
                confirmed_at = CASE WHEN p_action = 'confirm' OR (p_action = 'start' AND s.status = 'pending') THEN now() ELSE s.confirmed_at END,
                opted_out_at = CASE WHEN p_action IN ('stop', 'blocked') THEN now() ELSE s.opted_out_at END,
                updated_at = now()
            WHERE s.phone = p_phone
              AND (
                  (p_action = 'confirm' AND s.status = 'pending')
                  OR (p_action = 'stop' AND s.status <> 'opted_out')
                  OR (p_action = 'start' AND (${startCondition}))
                  OR (${blockedCondition})
              )
            RETURNING s.tenant_id
        )
        SELECT t.name::text FROM updated u JOIN tenants t ON t.id = u.tenant_id ORDER BY 1;
    END;
    $$
`;

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function up(knex) {
    // CREATE OR REPLACE keeps the function's grants
    await knex.raw(replyFunction(
        `s.status = 'pending' OR (s.status = 'opted_out' AND s.confirmed_at IS NOT NULL)`,
        `p_action = 'blocked' AND s.status = 'active'`
    ));
}

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function down(knex) {
    await knex.raw(replyFunction(
        `s.status = 'opted_out' AND s.confirmed_at IS NOT NULL`,
        'false'
    ));
}
