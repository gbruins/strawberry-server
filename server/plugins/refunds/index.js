import Joi from 'joi';
import RefundController from './RefundController.js';
import { sendQueuedRefundEmails } from './refundEmails.js';

// Refunds of paid orders from the admin (selloutPizza/specs/008-admin-refunds,
// contracts/refunds.md). Admin sessions only: refunds move money, so the storefront key and
// kitchen stations can never reach them (constitution II).

const ITEM = Joi.object({
    cart_item_id: Joi.string().uuid().required(),
    qty: Joi.number().integer().min(1).required()
});

// The refund request; preview takes the same body without reason, restock and request_id
const REFUND_BODY = {
    id: Joi.string().uuid().required(),
    kind: Joi.string().valid('full', 'items', 'custom').required(),
    items: Joi.when('kind', { is: 'items', then: Joi.array().items(ITEM).min(1).required(), otherwise: Joi.forbidden() }),
    amount: Joi.when('kind', { is: 'custom', then: Joi.number().integer().min(1).required(), otherwise: Joi.forbidden() })
};

const ADMIN_ONLY = { strategies: ['adminBearer'] };

export const refundsPlugin = {
    name: 'refundsPlugin',
    version: '1.0.0',
    register: async function (server, options) {
        const Ctrl = new RefundController();

        server.ext('onPostResponse', sendQueuedRefundEmails);

        server.route([
            {
                method: 'GET',
                path: '/cart/refunds',
                handler: (request, h) => Ctrl.stateHandler(request, h),
                options: {
                    description: 'A paid order\'s refunds and how much is still refundable',
                    auth: ADMIN_ONLY,
                    validate: { query: Joi.object({ id: Joi.string().uuid().required() }) }
                }
            },
            {
                method: 'POST',
                path: '/cart/refund/preview',
                handler: (request, h) => Ctrl.previewHandler(request, h),
                options: {
                    description: 'The exact amount a refund would be, without making it',
                    auth: ADMIN_ONLY,
                    validate: { payload: Joi.object(REFUND_BODY) }
                }
            },
            {
                method: 'POST',
                path: '/cart/refund',
                handler: (request, h) => Ctrl.createHandler(request, h),
                options: {
                    description: 'Refunds a paid order in full, by item, or by a custom amount, through Stripe',
                    auth: ADMIN_ONLY,
                    validate: {
                        payload: Joi.object({
                            ...REFUND_BODY,
                            reason: Joi.when('kind', {
                                is: 'custom',
                                then: Joi.string().trim().min(1).max(500).required(),
                                otherwise: Joi.string().trim().max(500).allow('', null)
                            }),
                            restock: Joi.boolean().default(false),
                            request_id: Joi.string().uuid().required()
                        })
                    }
                }
            }
        ]);
    }
};
