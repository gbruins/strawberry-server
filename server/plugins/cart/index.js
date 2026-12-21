import Joi from 'joi';
import CartController from './CartController.js';
import { sendQueuedKitchenAlerts } from '../kitchen/kitchenAlerts.js';
import CartItemController from './CartItemController.js';
import {
    getGenericConfig_SEARCH,
    getGenericConfig_GET,
    getGenericConfig_POST,
    getGenericConfig_PUT,
    getGenericConfig_DELETE
 } from '../../utils/routeUtils.js';
import { requireCartAccess, restrictStoreFields, redactCartForStore, getCartIdForItem } from './cartAccess.js';

export const cartPlugin = {
    name: 'cartPlugin',
    version: '1.0.0',
    register: async function (server, options) {
        const Ctrl = new CartController();
        const CartItemCtrl = new CartItemController();

        // Order alerts by text or email, after the kitchen-status response (kitchenAlerts.js)
        server.ext('onPostResponse', sendQueuedKitchenAlerts);

        server.route([
            getGenericConfig_SEARCH(Ctrl, {
                path: '/carts',
                options: {
                    description: 'Gets a list of carts',
                    auth: {
                        // App should not be able to see other carts
                        strategies: ['adminBearer']
                    }
                }
            }),

            getGenericConfig_GET(Ctrl, {
                path: '/cart',
                options: {
                    description: 'Gets a cart by ID',
                    auth: {
                        strategies: ['adminBearer', 'apiKey']
                    },
                    pre: [{ method: requireCartAccess((request) => request.query.id) }],
                    ext: { onPreResponse: { method: redactCartForStore } }
                }
            }),

            getGenericConfig_POST(Ctrl, {
                path: '/cart',
                options: {
                    description: 'Adds a new cart',
                    auth: {
                        strategies: ['adminBearer', 'apiKey']
                    },
                    pre: [{ method: restrictStoreFields }],
                    ext: { onPreResponse: { method: redactCartForStore } },
                    plugins: {
                        'hapi-rate-limit': { pathLimit: false, userPathLimit: 20 }
                    }
                }
            }),

            getGenericConfig_PUT(Ctrl, {
                path: '/cart',
                options: {
                    description: 'Updates a cart',
                    auth: {
                        strategies: ['adminBearer', 'apiKey']
                    },
                    pre: [
                        { method: requireCartAccess((request) => request.payload.id, { mutates: true }) },
                        { method: restrictStoreFields }
                    ],
                    ext: { onPreResponse: { method: redactCartForStore } }
                }
            }),

            getGenericConfig_DELETE(Ctrl, {
                path: '/cart',
                options: {
                    description: 'Deletes a cart',
                    auth: {
                        // App should not be able to delete carts
                        strategies: ['adminBearer']
                    }
                }
            }),

            {
                method: 'POST',
                path: '/cart/checkout',
                options: {
                    description: 'Creates a Stripe Checkout Session for a cart and returns its URL',
                    auth: {
                        strategies: ['adminBearer', 'apiKey']
                    },
                    pre: [{ method: requireCartAccess((request) => request.payload.id, { mutates: true, allowDuringCheckout: true }) }],
                    plugins: {
                        'hapi-rate-limit': { pathLimit: false, userPathLimit: 10 }
                    },
                    validate: {
                        payload: Joi.object({
                            ...Ctrl.getIdSchema()
                        })
                    },
                    handler: (request, h) => {
                        return Ctrl.checkoutHandler(request, h);
                    }
                }
            },

            {
                method: 'POST',
                path: '/cart/checkout/cancel',
                options: {
                    description: 'Abandons the open Stripe Checkout Session so the cart can be edited again',
                    auth: {
                        strategies: ['adminBearer', 'apiKey']
                    },
                    pre: [{ method: requireCartAccess((request) => request.payload.id, { mutates: true, allowDuringCheckout: true }) }],
                    validate: {
                        payload: Joi.object({
                            ...Ctrl.getIdSchema()
                        })
                    },
                    handler: (request, h) => {
                        return Ctrl.cancelCheckoutHandler(request, h);
                    }
                }
            },

            {
                method: 'GET',
                path: '/orders/confirmation',
                options: {
                    description: 'Order confirmation for the storefront, by the Stripe Checkout Session id in the return URL',
                    auth: {
                        strategies: ['adminBearer', 'apiKey']
                    },
                    plugins: {
                        // The confirmation page polls this while the order is still pending
                        'hapi-rate-limit': { pathLimit: false, userPathLimit: 120 }
                    },
                    validate: {
                        query: Joi.object({
                            session_id: Joi.string().max(255).required()
                        })
                    },
                    handler: (request, h) => {
                        return Ctrl.orderConfirmationHandler(request, h);
                    }
                }
            },

            {
                method: 'PUT',
                path: '/cart/customer_note',
                options: {
                    description: 'Updates the note the customer leaves for the kitchen',
                    auth: {
                        strategies: ['adminBearer', 'apiKey']
                    },
                    // The note is independent of what's already fixed in the Stripe session
                    // (unlike quantity/item changes), so it stays editable while checkout is in
                    // progress — the storefront keeps the field visible on that screen precisely
                    // so a visitor who never saw the unlocked cart still has a way to leave one.
                    pre: [{ method: requireCartAccess((request) => request.payload.id, { mutates: true, allowDuringCheckout: true }) }],
                    ext: { onPreResponse: { method: redactCartForStore } },
                    validate: {
                        payload: Joi.object({
                            ...Ctrl.getIdSchema(),
                            customer_note: Joi.string().trim().max(500).allow('', null).required()
                        })
                    },
                    handler: (request, h) => {
                        return Ctrl.updateCustomerNoteHandler(request, h);
                    }
                }
            },

            {
                method: 'PUT',
                path: '/cart/kitchen-status',
                options: {
                    description: 'Moves a kitchen ticket to the next status; completing one triggers the order-ready email',
                    auth: {
                        strategies: ['adminOrKitchenBearer']
                    },
                    validate: {
                        payload: Joi.object({
                            ...Ctrl.getIdSchema(),
                            kitchen_status: Joi.string().valid('queued', 'in_progress', 'completed').required()
                        })
                    },
                    handler: (request, h) => {
                        return Ctrl.updateKitchenStatusHandler(request, h);
                    }
                }
            },

            {
                method: 'PUT',
                path: '/cart/notes',
                options: {
                    description: 'Updates the admin notes for a cart',
                    auth: {
                        strategies: ['adminBearer']
                    },
                    validate: {
                        payload: Joi.object({
                            ...Ctrl.getIdSchema(),
                            ...Ctrl.getAdminNotesSchema(),
                        })
                    },
                    handler: (request, h) => {
                        return Ctrl.updateOrderNotesHandler(request, h);
                    }
                }
            },

            // CART ITEMS
            {
                method: 'POST',
                path: '/cart/item',
                options: {
                    description: 'Adds an item to Cart',
                    ext: { onPreResponse: { method: redactCartForStore } },
                    auth: {
                        strategies: ['adminBearer', 'apiKey']
                    },
                    pre: [{ method: requireCartAccess((request) => request.payload.cart_id, { mutates: true }) }],
                    validate: {
                        payload: Joi.object({
                            ...CartItemCtrl.service.getValidationSchemaForAdd()
                        })
                    },
                    handler: (request, h) => {
                        return CartItemCtrl.createHandler(request, h);
                    }
                }
            },
            {
                method: 'PUT',
                path: '/cart/item',
                options: {
                    description: 'Updates a CartItem',
                    ext: { onPreResponse: { method: redactCartForStore } },
                    auth: {
                        strategies: ['adminBearer', 'apiKey']
                    },
                    pre: [{ method: requireCartAccess((request) => getCartIdForItem(request.payload.id, request.app.trx), { mutates: true }) }],
                    validate: {
                        payload: Joi.object({
                            ...CartItemCtrl.service.getValidationSchemaForUpdate()
                        })
                    },
                    handler: (request, h) => {
                        return CartItemCtrl.updateHandler(request, h);
                    }
                }
            },
            {
                method: 'DELETE',
                path: '/cart/item',
                options: {
                    description: 'Deletes a CartItem',
                    ext: { onPreResponse: { method: redactCartForStore } },
                    auth: {
                        strategies: ['adminBearer', 'apiKey']
                    },
                    pre: [{ method: requireCartAccess((request) => getCartIdForItem(request.query.id, request.app.trx), { mutates: true }) }],
                    validate: {
                        query: Joi.object({
                            ...CartItemCtrl.service.getValidationSchemaForId()
                        })
                    },
                    handler: (request, h) => {
                        return CartItemCtrl.deleteHandler(request, h);
                    }
                }
            },
        ]);
    }
}


