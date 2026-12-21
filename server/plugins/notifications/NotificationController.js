import Boom from '@hapi/boom';
import { getStorefrontUrl } from '../../utils/storefrontUrl.js';
import { isQuietHours, openingText, sendOpeningTexts } from '../smsSubscribers/openingTexts.js';
import { openingPushPayload, sendPush } from '../pushSubscriptions/PushService.js';

// Texts are sent one by one, so a partial failure still counts the ones that went out. A
// number Twilio says has opted out (replied STOP) is marked so, and not counted as a failure.
async function sendTexts({ service, tenant, subscribers }) {
    if (!subscribers.length) {
        return { sentIds: [], optedOutIds: [], failedCount: 0 };
    }

    try {
        return await sendOpeningTexts({ subscribers, body: openingText({ service, tenant, storefrontUrl: getStorefrontUrl() }) });
    }
    catch (err) {
        global.logger.error(err);
        return { sentIds: [], optedOutIds: [], failedCount: subscribers.length };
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

// Tests set the clock to check quiet hours; passing nothing restores the real one
let _now = () => new Date();

export function setNotifyClock(fn) {
    _now = fn || (() => new Date());
}

export default class NotificationController {

    /**
     * POST /services/notify?id=... (admin): staff's explicit "Notify subscribers" action. Texts
     * every confirmed SMS subscriber (selloutPizza/specs/012-sms-opening-alerts) and pushes to
     * every saved browser push subscription. AWAITS the sends: the notification_sends audit
     * row is only written after at least one real success, so the "already notified" indicator
     * never shows a send that didn't happen. Zero subscribers is a normal 200, not an error.
     *
     * Texts are marketing, so they're refused outside 8am-8pm in the shop's time zone.
     */
    notifyHandler = async (request, h) => {
        try {
            const trx = request.app.trx;
            const tenantId = request.app.tenantId;

            const service = await trx('service').where({ id: request.query.id }).first();

            if (!service) {
                throw Boom.notFound();
            }

            // A service with no start time would be announced as the 1969 Unix epoch
            if (!service.start_at) {
                throw Boom.badRequest('This service has no scheduled start time to notify subscribers about');
            }

            const tenant = await trx('tenants').where({ id: tenantId }).first('name', 'timezone');

            const subscribers = await trx('sms_subscribers').where({ status: 'active' }).select('id', 'phone');
            const subscriptions = await trx('push_subscriptions').select('id', 'endpoint', 'p256dh', 'auth');

            if (!subscribers.length && !subscriptions.length) {
                return h.apiSuccess({ sent: true, smsCount: 0, pushCount: 0 });
            }

            if (subscribers.length && isQuietHours(_now(), tenant?.timezone)) {
                throw Boom.conflict('Texts can only go out between 8am and 8pm', { code: 'quiet_hours' });
            }

            // Text and push are separate channels: one failing must not stop the other, and
            // the action only fails when it reached nobody at all (see below).
            const [smsOutcome, pushOutcome] = await Promise.all([
                sendTexts({ service, tenant, subscribers }),
                sendPushes({ service, tenant, subscriptions })
            ]);

            const now = new Date();

            if (smsOutcome.optedOutIds.length) {
                await trx('sms_subscribers').whereIn('id', smsOutcome.optedOutIds).update({ status: 'opted_out', opted_out_at: now, updated_at: now });
            }

            if (smsOutcome.sentIds.length) {
                await trx('sms_subscribers').whereIn('id', smsOutcome.sentIds).update({ last_sent_at: now });
            }

            // Subscriptions the push service says are gone can never be delivered to again
            if (pushOutcome.goneIds.length) {
                await trx('push_subscriptions').whereIn('id', pushOutcome.goneIds).del();
            }

            if (pushOutcome.sentIds.length) {
                await trx('push_subscriptions').whereIn('id', pushOutcome.sentIds).update({ last_sent_at: now });
            }

            // Only a send with at least one real success (on either channel) writes the audit
            // row: reporting "sent" for a send that reached nobody would mislead staff.
            if (smsOutcome.sentIds.length === 0 && pushOutcome.sentIds.length === 0) {
                // Everyone had opted out or every push subscription had expired: that is "no
                // subscribers", not a failed send, and the cleanup above must commit
                if (!smsOutcome.failedCount && !pushOutcome.failedCount) {
                    return h.apiSuccess({ sent: true, smsCount: 0, pushCount: 0 });
                }

                throw Boom.badGateway('Failed to send the notification — nothing was sent, no record was kept');
            }

            await trx('notification_sends').insert({
                tenant_id: tenantId,
                service_id: service.id,
                sms_count: smsOutcome.sentIds.length,
                push_count: pushOutcome.sentIds.length
            });

            return h.apiSuccess({ sent: true, smsCount: smsOutcome.sentIds.length, pushCount: pushOutcome.sentIds.length });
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
