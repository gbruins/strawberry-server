import Boom from '@hapi/boom';
import { sendOpeningNotification } from './NotificationService.js';
import { openingPushPayload, sendPush } from '../pushSubscriptions/PushService.js';

// Logged, not thrown: a PARTIAL failure (some recipients bounced/rejected, others succeeded)
// still counts as a real send for the ones that succeeded. A whole-batch failure (Postmark
// down) counts as zero successes, so push can still go out.
async function sendEmails({ service, tenant, recipients }) {
    if (!recipients.length) {
        return { successCount: 0 };
    }

    try {
        const results = await sendOpeningNotification({ service, tenant, recipients });
        const failures = results.filter((r) => !r.success);

        if (failures.length) {
            global.logger.error('Notification email had failures', { meta: failures });
        }

        return { successCount: results.length - failures.length };
    }
    catch (err) {
        global.logger.error(err);
        return { successCount: 0 };
    }
}

async function sendPushes({ service, tenant, subscriptions }) {
    if (!subscriptions.length) {
        return { sentIds: [], goneIds: [], failedCount: 0 };
    }

    try {
        const results = await sendPush({ subscriptions, payload: openingPushPayload({ service, tenant }) });
        const failures = results.filter((r) => !r.success && !r.gone);

        if (failures.length) {
            global.logger.error('Notification push had failures', { meta: failures });
        }

        return {
            sentIds: results.filter((r) => r.success).map((r) => r.id),
            goneIds: results.filter((r) => r.gone).map((r) => r.id),
            failedCount: failures.length
        };
    }
    catch (err) {
        global.logger.error(err);
        return { sentIds: [], goneIds: [], failedCount: subscriptions.length };
    }
}

export default class NotificationController {

    /**
     * POST /services/notify?id=... (admin) — staff's explicit, manual "Notify subscribers"
     * action (FR-005/FR-006). Emails every active subscriber and pushes to every saved
     * browser push subscription. AWAITS the actual sends (research.md #2 — not
     * fire-and-forget, unlike ServiceMenuController's publish() pattern): the
     * notification_sends audit row is only written after confirmed success, so FR-007's
     * "already notified" indicator never shows a send that didn't really happen. Zero active
     * subscribers is a normal 200 (FR-012), not an error.
     */
    notifyHandler = async (request, h) => {
        try {
            const trx = request.app.trx;
            const tenantId = request.app.tenantId;

            const service = await trx('service').where({ id: request.query.id }).first();

            if (!service) {
                throw Boom.notFound();
            }

            // Found by QA review: notifying about an opening with no scheduled start time would
            // otherwise reach Postmark and produce a real, broken-looking email ("...open
            // Wednesday, December 31 at 7:00 PM" — the 1969 Unix epoch formatted in the
            // tenant's zone) sent to real subscribers. There is nothing meaningful to tell them
            // for a service in this state.
            if (!service.start_at) {
                throw Boom.badRequest('This service has no scheduled start time to notify subscribers about');
            }

            const tenant = await trx('tenants').where({ id: tenantId }).first(
                'name', 'timezone',
                'address_line1', 'address_line2', 'address_city', 'address_state', 'address_postal_code', 'address_phone'
            );

            const subscribers = await trx('email_subscribers')
                .where({ status: 'subscribed' })
                .select('email');

            const recipients = subscribers.map((s) => s.email);

            const subscriptions = await trx('push_subscriptions').select('id', 'endpoint', 'p256dh', 'auth');

            if (!recipients.length && !subscriptions.length) {
                return h.apiSuccess({ sent: true, recipientCount: 0, pushCount: 0 });
            }

            // Email and push are separate channels: one failing must not stop the other, and
            // the action only fails when it reached nobody at all (see below).
            const [emailOutcome, pushOutcome] = await Promise.all([
                sendEmails({ service, tenant, recipients }),
                sendPushes({ service, tenant, subscriptions })
            ]);

            // Subscriptions the push service says are gone can never be delivered to again
            if (pushOutcome.goneIds.length) {
                await trx('push_subscriptions').whereIn('id', pushOutcome.goneIds).del();
            }

            if (pushOutcome.sentIds.length) {
                await trx('push_subscriptions').whereIn('id', pushOutcome.sentIds).update({ last_sent_at: new Date() });
            }

            // Found by QA review: a batch call that RESOLVES normally with every single
            // recipient individually rejected (e.g. a broadcast stream not yet approved, or
            // every address bouncing) must not write a notification_sends row and return 200
            // — indistinguishable from the genuine "no subscribers" case, silently lying to
            // staff that a send that reached nobody had succeeded. Only a send with at least
            // one real success (on either channel) writes the audit row.
            if (emailOutcome.successCount === 0 && pushOutcome.sentIds.length === 0) {
                // Every push subscription had expired and nobody is on the email list: that
                // is "no subscribers", not a failed send, and the cleanup above must commit
                if (!recipients.length && !pushOutcome.failedCount) {
                    return h.apiSuccess({ sent: true, recipientCount: 0, pushCount: 0 });
                }

                throw Boom.badGateway('Failed to send the notification — nothing was sent, no record was kept');
            }

            await trx('notification_sends').insert({
                tenant_id: tenantId,
                service_id: service.id,
                recipient_count: emailOutcome.successCount,
                push_count: pushOutcome.sentIds.length
            });

            return h.apiSuccess({ sent: true, recipientCount: emailOutcome.successCount, pushCount: pushOutcome.sentIds.length });
        }
        catch (err) {
            if (err.isBoom) {
                throw err;
            }

            global.logger.error(err);
            throw Boom.badImplementation();
        }
    }

}
