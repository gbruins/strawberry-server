import Boom from '@hapi/boom';
import BaseService from '../base/BaseService.js';
import SmsSubscriberModel from './SmsSubscriberModel.js';
import { normalizePhone, sendSms } from '../sms/SmsService.js';

// Signups for "we're open" texts (selloutPizza/specs/012-sms-opening-alerts). A signup is
// 'pending' until the customer replies YES to the confirmation text (smsReplies.js).

// One confirmation text per phone per this long, so a signup form can't flood someone's phone
export const CONFIRMATION_COOLDOWN_MS = 10 * 60 * 1000;

// Signups from one address per hour before it's refused
export const SIGNUPS_PER_IP_PER_HOUR = 10;

export function confirmationText(tenantName) {
    return `${tenantName}: Reply YES to get a text when we open for orders. Msg & data rates may apply. Msg frequency varies. Reply STOP to opt out, HELP for help.`;
}

export default class SmsSubscriberService extends BaseService {

    constructor() {
        super(new SmsSubscriberModel());
    }

    /**
     * Records a signup and texts the confirmation. Already active: nothing to do. Pending or
     * opted out (or new): pending again with this consent, and a confirmation text unless one
     * went out in the last CONFIRMATION_COOLDOWN_MS. The caller gets the same answer either
     * way, so the endpoint can't be used to learn whether a number is subscribed.
     *
     * @returns {Promise<{ phone: string, texted: boolean }>}
     */
    async subscribe({ trx, tenantId, phone: rawPhone, source, consentText, ip, userAgent, now = new Date() }) {
        const phone = normalizePhone(rawPhone);

        if (!phone) {
            throw Boom.badRequest('Not a valid phone number', { code: 'invalid_phone' });
        }

        const [{ count }] = await trx('sms_subscribers')
            .where({ ip })
            .where('consented_at', '>', new Date(now.getTime() - 60 * 60 * 1000))
            .count('* as count');

        if (ip && Number(count) >= SIGNUPS_PER_IP_PER_HOUR) {
            throw Boom.tooManyRequests('Too many signups, please try again later');
        }

        const existing = await trx('sms_subscribers').where({ phone }).first('id', 'status', 'confirmation_sent_at');

        if (existing?.status === 'active') {
            return { phone, texted: false };
        }

        const consent = {
            status: 'pending',
            source,
            consent_text: consentText,
            consented_at: now,
            ip: ip || null,
            user_agent: (userAgent || '').slice(0, 512) || null,
            updated_at: now
        };

        const recentlyTexted = existing?.confirmation_sent_at
            && now.getTime() - new Date(existing.confirmation_sent_at).getTime() < CONFIRMATION_COOLDOWN_MS;

        const [row] = existing
            ? await trx('sms_subscribers').where({ id: existing.id }).update(consent).returning(['id'])
            : await trx('sms_subscribers').insert({ tenant_id: tenantId, phone, ...consent }).returning(['id']);

        if (recentlyTexted) {
            return { phone, texted: false };
        }

        const tenant = await trx('tenants').where({ id: tenantId }).first('name');

        try {
            await sendSms({ to: phone, body: confirmationText(tenant?.name || 'We') });
            await trx('sms_subscribers').where({ id: row.id }).update({ confirmation_sent_at: now });
        }
        catch (err) {
            // Most often a number that replied STOP before: Twilio won't text it until they
            // send START. The signup stays pending; nothing to tell the browser.
            global.logger.error('SMS signup: confirmation text not sent', { meta: { subscriber_id: row.id, message: err.message } });
            return { phone, texted: false };
        }

        return { phone, texted: true };
    }

    /** Staff removing a subscriber is the same as them replying STOP: they can sign up again */
    async del(config) {
        return this.update({
            ...config,
            data: { status: 'opted_out', opted_out_at: new Date(), updated_at: new Date() }
        });
    }
}
