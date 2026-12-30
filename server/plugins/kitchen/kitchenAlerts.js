// Customer alerts as a kitchen ticket moves:
// - in_progress → "in the oven", with the wait estimate, so the customer leaves now
// - completed   → "ready at the window"
//
// Each goes by text to the checkout phone, falling back to the order-ready email when there's
// no usable phone, texting is off or Twilio refuses (e.g. the customer replied STOP).
//
// Claimed inside the request transaction with a conditional UPDATE ... WHERE <column> IS NULL,
// so a stage alerts once even if two tablets race or a ticket goes back and forward again.
// Sent after the response (onPostResponse, like refundEmails.js): the transaction has
// committed by then, and the kitchen tablet never waits on Twilio or Postmark.
import { getQueueEstimate } from '../service/QueueEstimate.js';
import { formatTenantAddress, formatWaitRange, sendOrderReadyEmail } from '../notifications/NotificationService.js';
import { sendSms, SmsError, TWILIO_OPTED_OUT } from '../sms/SmsService.js';

const STAGES = {
    in_progress: { stage: 'oven', column: 'kitchen_oven_alert_sent_at' },
    completed: { stage: 'ready', column: 'kitchen_ready_alert_sent_at' }
};

const ADDRESS_FIELDS = ['address_line1', 'address_line2', 'address_city', 'address_state', 'address_postal_code', 'address_phone'];

let _senders = { sms: sendSms, email: sendOrderReadyEmail };

// Tests capture alerts instead of calling Twilio/Postmark; passing nothing restores the real ones
export function setKitchenAlertSenders(senders) {
    _senders = { sms: sendSms, email: sendOrderReadyEmail, ...(senders || {}) };
}


/** The text for a stage. Kept short: one SMS segment where possible. */
export function alertText({ stage, tenantName, pickupCode, waitMinutes, tenantAddress }) {
    const name = tenantName || 'Your pizza';
    // Early in the text, so it shows in the notification preview: customers forget they need it
    const showCode = `Show this code at pickup: ${pickupCode}.`;

    if (stage === 'ready') {
        return `${name}: Your order is ready! ${showCode} Come grab it while it's hot.`;
    }

    const range = formatWaitRange(waitMinutes);
    const address = formatTenantAddress(tenantAddress || {});
    const where = address ? ` Pick up at ${[address.line1, address.cityStateZip].filter(Boolean).join(', ')}.` : '';

    return `${name}: Your order is in the oven! ${showCode}${range ? ` Ready in about ${range}.` : ''}`
        + ` Head over now so it's hot when you get here.${where} Reply STOP to opt out.`;
}


/**
 * Claims the alert for the stage a ticket just moved to and gathers what sending needs, while
 * the request's tenant context is still set. Null when the stage has no alert or it was
 * already sent.
 */
export async function claimKitchenAlert(trx, cartId, nextStatus) {
    const config = STAGES[nextStatus];

    if (!config) {
        return null;
    }

    const [cart] = await trx('carts')
        .where({ id: cartId })
        .whereNull(config.column)
        .update({ [config.column]: trx.fn.now() })
        .returning(['id', 'tenant_id', 'pickup_code', 'billing_phone', 'billing_email']);

    if (!cart) {
        return null;
    }

    const tenant = await trx('tenants').where({ id: cart.tenant_id }).first('name', ...ADDRESS_FIELDS);

    // The estimate is a nice-to-have in the text: a failure must not fail the status change
    // (in a savepoint, so a failed query doesn't abort the request's transaction)
    const estimate = config.stage === 'oven'
        ? await trx.transaction((sp) => getQueueEstimate(cart.id, {}, sp)).catch((err) => {
            global.logger.error(err, { meta: { cart_id: cart.id } });
            return null;
        })
        : null;

    return {
        cartId: cart.id,
        stage: config.stage,
        tenantName: tenant?.name,
        tenantAddress: tenant || {},
        pickupCode: cart.pickup_code,
        phone: cart.billing_phone,
        email: cart.billing_email,
        waitMinutes: estimate?.wait_minutes ?? null
    };
}


/**
 * Sends one claimed alert: text first, then email. Resolves to the channel used ('sms',
 * 'email' or 'none'); never throws.
 */
export async function deliverKitchenAlert(alert) {
    const meta = { cart_id: alert.cartId, stage: alert.stage };

    if (alert.phone) {
        try {
            await _senders.sms({ to: alert.phone, body: alertText(alert) });
            return 'sms';
        }
        catch (err) {
            const optedOut = err instanceof SmsError && err.code === TWILIO_OPTED_OUT;
            global.logger[optedOut ? 'info' : 'error']('Kitchen alert text not sent; trying email', { meta: { ...meta, message: err.message } });
        }
    }

    if (alert.email) {
        try {
            await _senders.email({
                stage: alert.stage,
                tenantName: alert.tenantName,
                billingEmail: alert.email,
                pickupCode: alert.pickupCode,
                tenantAddress: alert.tenantAddress,
                waitMinutes: alert.waitMinutes
            });
            return 'email';
        }
        catch (err) {
            global.logger.error('Kitchen alert email failed', { meta: { ...meta, message: err.message } });
        }
    }

    global.logger.info('Kitchen alert: no way to reach the customer', { meta });
    return 'none';
}


export function sendQueuedKitchenAlerts(request, h) {
    const queued = request.app.kitchenAlerts;
    const response = request.response;
    const status = response?.isBoom ? response.output.statusCode : response?.statusCode;

    if (queued?.length && status && status < 400) {
        Promise.all(queued.map(deliverKitchenAlert)).catch((err) => global.logger.error(err));
    }

    return h.continue;
}
