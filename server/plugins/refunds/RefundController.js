import { createRefund, getRefundState, previewRefund } from './RefundService.js';

// Refunds of paid orders from the admin (selloutPizza/specs/008-admin-refunds,
// contracts/refunds.md). The service does every check and calculation; these handlers only
// pass the request through, and queue the customer email to send after the commit.
export default class RefundController {

    ctx(request) {
        return {
            now: new Date(),
            tenantId: request.app.tenantId,
            adminUserId: request.auth.credentials?.id ?? null,
            adminEmail: request.auth.credentials?.email ?? null
        };
    }

    /** GET /cart/refunds?id= */
    async stateHandler(request, h) {
        return h.apiSuccess(await getRefundState(request.query.id, this.ctx(request), request.app.trx));
    }

    /** POST /cart/refund/preview */
    async previewHandler(request, h) {
        return h.apiSuccess(await previewRefund(request.payload, this.ctx(request), request.app.trx));
    }

    /** POST /cart/refund */
    async createHandler(request, h) {
        const { refund, restock_applied, refundable, email } = await createRefund(request.payload, this.ctx(request), request.app.trx);

        // Sent by sendQueuedRefundEmails (index.js) once the response, and so the transaction,
        // has succeeded: a refund that rolled back is never emailed
        if (email) {
            request.app.refundEmails = [...(request.app.refundEmails ?? []), email];
        }

        return h.apiSuccess({ ...refund, restock_applied, refundable });
    }
}
