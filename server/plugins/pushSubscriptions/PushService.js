import { formatWindow } from '../notifications/NotificationService.js';
import { getWebPushClient } from './webPushClient.js';

// The notify action holds the request transaction open while it sends, like the email batch
// (NotificationService.getClient's 10s timeout), so every push request is bounded and only a
// few run at once.
const SEND_TIMEOUT_MS = 10000;
const CONCURRENCY = 10;

// An opening alert is useless once the service is over: let the push service drop it after
// 12 hours if the phone stays offline that long.
const TTL_SECONDS = 12 * 60 * 60;

// 404 and 410 mean the browser threw the subscription away (permission revoked, app removed).
// Those rows can never be delivered to again, so the caller deletes them.
const GONE_STATUSES = new Set([404, 410]);

// Worded like the opening email ("<name> is open <window>"), since staff may send it before
// the service starts as well as at the start
export function openingPushPayload({ service, tenant }) {
    const windowText = formatWindow(service, tenant.timezone);

    return {
        title: `${tenant.name} is open`,
        body: service.notes ? `${windowText}\n${service.notes}` : windowText,
        url: '/',
        // Same tag for the same service, so a resend replaces the earlier notification
        // instead of stacking a second one
        tag: `opening-${service.id}`
    };
}

/**
 * Sends one notification to every given subscription. Never throws for a single bad
 * subscription: returns one result per subscription, in order, so the caller can count
 * successes and delete the ones the push service says are gone.
 *
 * @param {{ subscriptions: { id: string, endpoint: string, p256dh: string, auth: string }[], payload: object }} args
 */
export async function sendPush({ subscriptions, payload }) {
    const client = getWebPushClient();
    const body = JSON.stringify(payload);
    const results = new Array(subscriptions.length);
    let next = 0;

    async function worker() {
        while (next < subscriptions.length) {
            const i = next++;
            const sub = subscriptions[i];

            try {
                await client.send(
                    { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
                    body,
                    { TTL: TTL_SECONDS, urgency: 'high', timeout: SEND_TIMEOUT_MS }
                );
                results[i] = { id: sub.id, success: true, gone: false };
            }
            catch (err) {
                results[i] = {
                    id: sub.id,
                    success: false,
                    gone: GONE_STATUSES.has(err?.statusCode),
                    statusCode: err?.statusCode ?? null,
                    message: err?.body || err?.message
                };
            }
        }
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, subscriptions.length) }, worker));

    return results;
}
