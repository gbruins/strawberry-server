import { formatInTimeZone } from 'date-fns-tz';
import { displayHost, formatWindow } from '../notifications/NotificationService.js';
import { sendSms, SmsError, TWILIO_OPTED_OUT } from '../sms/SmsService.js';

// The "we're open" text to every active subscriber (selloutPizza/specs/012-sms-opening-alerts),
// sent from POST /services/notify alongside Web Push.

const CONCURRENCY = 10;

// Marketing texts only between these hours in the shop's time zone (some states limit them to
// about 8am-9pm; this stays inside that)
export const QUIET_HOURS = { from: 20, to: 8 };

export function isQuietHours(now, timezone) {
    const hour = Number(formatInTimeZone(now, timezone || 'UTC', 'H'));

    return hour >= QUIET_HOURS.from || hour < QUIET_HOURS.to;
}


export function openingText({ service, tenant, storefrontUrl }) {
    const windowText = formatWindow(service, tenant.timezone);

    return `${tenant.name} is open ${windowText}! Order at ${displayHost(storefrontUrl)} - pizzas are limited. Reply STOP to opt out.`;
}


/**
 * Texts every subscriber, a few at a time. Never throws for one bad number: returns who got
 * it, who has opted out at the carrier (Twilio 21610), and how many failed otherwise.
 *
 * @param {{ subscribers: { id: string, phone: string }[], body: string }} args
 */
export async function sendOpeningTexts({ subscribers, body }) {
    const sentIds = [];
    const optedOutIds = [];
    let failedCount = 0;
    let next = 0;

    async function worker() {
        while (next < subscribers.length) {
            const subscriber = subscribers[next++];

            try {
                await sendSms({ to: subscriber.phone, body });
                sentIds.push(subscriber.id);
            }
            catch (err) {
                if (err instanceof SmsError && err.code === TWILIO_OPTED_OUT) {
                    optedOutIds.push(subscriber.id);
                }
                else {
                    failedCount++;
                    global.logger.error('Opening text failed', { meta: { subscriber_id: subscriber.id, message: err.message } });
                }
            }
        }
    }

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, subscribers.length) }, worker));

    return { sentIds, optedOutIds, failedCount };
}
