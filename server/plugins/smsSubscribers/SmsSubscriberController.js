import Boom from '@hapi/boom';
import BaseController from '../base/BaseController.js';
import SmsSubscriberService from './SmsSubscriberService.js';
import { handleDeliveryStatus, handleReply, isValidTwilioRequest, twiml } from './smsReplies.js';
import { statusCallbackUrl } from '../sms/SmsService.js';
import { getClientIp } from '../../utils/clientIp.js';
import { isSessionId } from '../cart/CheckoutService.js';

function unexpected(err) {
    if (err.isBoom) {
        throw err;
    }

    global.logger.error(err);
    throw Boom.badImplementation();
}

export default class SmsSubscriberController extends BaseController {

    constructor() {
        super(new SmsSubscriberService());
    }

    signup(request, phone, source) {
        return this.service.subscribe({
            trx: request.app.trx,
            tenantId: request.app.tenantId,
            phone,
            source,
            consentText: request.payload.consent_text,
            ip: getClientIp(request),
            userAgent: request.headers['user-agent']
        });
    }

    /** POST /subscribers (store key): the storefront's "text me when you open" form */
    subscribeHandler = async (request, h) => {
        try {
            await this.signup(request, request.payload.phone, 'form');

            return h.apiSuccess({ status: 'check_texts' });
        }
        catch (err) {
            return unexpected(err);
        }
    }

    /**
     * POST /subscribers/from-order (store key): the order-complete page's one-tap signup, with
     * the phone from checkout. Found by the Checkout Session id, like the order confirmation;
     * the browser only ever gets the last four digits back.
     */
    fromOrderHandler = async (request, h) => {
        try {
            const sessionId = request.payload.session_id;
            const cart = isSessionId(sessionId)
                ? await request.app.trx('carts').where({ stripe_order_id: sessionId }).whereNotNull('closed_at').whereNull('deleted_at').first('billing_phone')
                : null;

            if (!cart) {
                throw Boom.notFound();
            }

            if (!cart.billing_phone) {
                throw Boom.badRequest('This order has no phone number', { code: 'no_phone' });
            }

            const { phone } = await this.signup(request, cart.billing_phone, 'order');

            return h.apiSuccess({ status: 'check_texts', phone_last4: phone.slice(-4) });
        }
        catch (err) {
            return unexpected(err);
        }
    }

    /** GET /subscribers/count (admin): confirmed subscribers, the ones a notify will text */
    countHandler = async (request, h) => {
        try {
            const [{ count }] = await request.app.trx('sms_subscribers').where({ status: 'active' }).count('* as count');

            return h.apiSuccess({ activeCount: Number(count) });
        }
        catch (err) {
            return unexpected(err);
        }
    }

    /**
     * POST /sms/inbound (Twilio, no auth): a text a customer sent back. Checked against
     * Twilio's signature over TWILIO_INBOUND_URL, the exact URL set on the Twilio number;
     * the URL can't be rebuilt reliably from behind Render's proxy. Answers in TwiML: the opt-in
     * confirmation for a YES that confirmed a signup, otherwise empty.
     */
    inboundHandler = async (request, h) => {
        const respond = (message = null) => h.response(twiml(message)).type('text/xml');

        try {
            const params = request.payload || {};
            const valid = isValidTwilioRequest({
                signature: request.headers['x-twilio-signature'],
                url: process.env.TWILIO_INBOUND_URL,
                params,
                authToken: process.env.TWILIO_AUTH_TOKEN
            });

            if (!valid) {
                global.logger.warn('SMS reply with a bad or missing Twilio signature');
                return h.response(twiml()).type('text/xml').code(403);
            }

            return respond(await handleReply({ from: params.From, body: params.Body }));
        }
        catch (err) {
            global.logger.error(err);
            // Twilio retries nothing on a 200; an empty reply is the safe answer
            return respond();
        }
    }

    /**
     * POST /sms/status (Twilio, no auth): a delivery report for a text we sent, requested per
     * text with StatusCallback. Signed over statusCallbackUrl() (TWILIO_INBOUND_URL's sibling).
     */
    statusHandler = async (request, h) => {
        try {
            const params = request.payload || {};
            const valid = isValidTwilioRequest({
                signature: request.headers['x-twilio-signature'],
                url: statusCallbackUrl(),
                params,
                authToken: process.env.TWILIO_AUTH_TOKEN
            });

            if (!valid) {
                global.logger.warn('SMS delivery report with a bad or missing Twilio signature');
                return h.response().code(403);
            }

            await handleDeliveryStatus({ to: params.To, status: params.MessageStatus, errorCode: params.ErrorCode });
        }
        catch (err) {
            global.logger.error(err);
        }

        return h.response().code(204);
    }
}
