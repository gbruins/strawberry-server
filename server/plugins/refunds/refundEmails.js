import { withTenant } from '../../db/withTenant.js';
import { sendRefundEmail } from '../notifications/NotificationService.js';

// Sends the customer's refund email after the refund is committed (selloutPizza/specs/
// 008-admin-refunds, research R7). Registered as onPostResponse, like products'
// runQueuedCleanup: the request transaction commits in onPreResponse, so a refund that rolled
// back is never emailed. A failed email never undoes the refund; it's recorded on the refund.

let _send = sendRefundEmail;

// Tests capture emails instead of calling Postmark; passing nothing restores the real sender
export function setRefundEmailSender(fn) {
    _send = fn || sendRefundEmail;
}

async function recordStatus(email, status) {
    await withTenant(email.tenantId, (trx) => trx('refunds').where({ id: email.refundId }).update({ email_status: status }));
}

async function deliver(email) {
    if (!email.billingEmail) {
        await recordStatus(email, 'skipped');
        return;
    }

    try {
        await _send(email);
        await recordStatus(email, 'sent');
    }
    catch (err) {
        global.logger.error('Refund email failed; the refund stands', { meta: { refund_id: email.refundId, message: err.message } });
        await recordStatus(email, 'failed').catch(() => {});
    }
}

export function sendQueuedRefundEmails(request, h) {
    const queued = request.app.refundEmails;
    const response = request.response;
    const status = response?.isBoom ? response.output.statusCode : response?.statusCode;

    if (queued?.length && status && status < 400) {
        // After the response: the customer's email never delays the owner's refund
        Promise.all(queued.map(deliver)).catch((err) => global.logger.error(err));
    }

    return h.continue;
}

