// The storefront's top-customers leaderboard (selloutPizza/specs/011-leaderboard). A customer
// is a lower-cased, trimmed billing email, as in the dashboard's customersFor
// (reports/DashboardReport.js). Paid orders count; fully refunded ones don't.
//
// Only a display name ("Greg B.") and an order count leave the server: never the email,
// phone or full last name.
import db from '../../db/knex.js';

export const LEADERBOARD_SIZE = 10;


/** Emails left off the board (the owner's own test orders): LEADERBOARD_EXCLUDE_EMAILS, comma-separated */
export function excludedEmails(env = process.env) {
    return (env.LEADERBOARD_EXCLUDE_EMAILS || '')
        .split(',')
        .map((email) => email.trim().toLowerCase())
        .filter(Boolean);
}


const titleCase = (text) => text.toLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (_, sep, letter) => sep + letter.toUpperCase());


/**
 * "Greg B." from a first and last name: the first name title-cased, and the last name's
 * initial. Null without a first name; the storefront shows its own placeholder then.
 */
export function displayName(firstName, lastName) {
    const first = (firstName || '').trim().replace(/\s+/g, ' ');

    if (!first) {
        return null;
    }

    const initial = (lastName || '').trim().match(/\p{L}/u)?.[0];

    return initial ? `${titleCase(first)} ${initial.toUpperCase()}.` : titleCase(first);
}


/**
 * The top customers by paid orders. Ties go to whoever reached their count first. Names come
 * from each customer's most recent order that has one.
 *
 * @returns {Promise<{ rank: number, display_name: string|null, order_count: number }[]>}
 */
export async function getLeaderboard({ limit = LEADERBOARD_SIZE, exclude = excludedEmails() } = {}, knex = db) {
    const customer = `nullif(lower(trim(c.billing_email)), '')`;
    const latestNamed = (column) => `(array_agg(c."${column}" order by c.closed_at desc, c.id desc) filter (where nullif(trim(c."${column}"), '') is not null))[1]`;

    const query = knex('carts as c')
        .whereNotNull('c.closed_at')
        .whereNull('c.deleted_at')
        .where((q) => q.whereNull('c.refund_state').orWhere('c.refund_state', '<>', 'full'))
        .whereRaw(`${customer} is not null`)
        .groupByRaw(customer)
        .select(
            knex.raw('count(*)::int as order_count'),
            knex.raw(`${latestNamed('billing_firstName')} as first_name`),
            knex.raw(`${latestNamed('billing_lastName')} as last_name`)
        )
        .orderBy([{ column: 'order_count', order: 'desc' }])
        .orderByRaw('max(c.closed_at) asc')
        .limit(limit);

    if (exclude.length) {
        query.whereRaw(`${customer} <> all(?)`, [exclude]);
    }

    const rows = await query;

    return rows.map((row, index) => ({
        rank: index + 1,
        display_name: displayName(row.first_name, row.last_name),
        order_count: row.order_count
    }));
}
