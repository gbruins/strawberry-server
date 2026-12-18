import Joi from 'joi';
import Boom from '@hapi/boom';
import { vapidConfig } from './webPushClient.js';

// Web Push opening alerts for the storefront PWA. The storefront saves its browser's
// PushSubscription here; POST /services/notify (notifications plugin) sends to every row
// alongside the email. All three routes use the store API key, like POST /subscribers.

const STORE_KEY = { strategies: ['apiKey'] };

// Push service URLs are https and a few hundred characters at most
const ENDPOINT = Joi.string().uri({ scheme: ['https'] }).max(2048).required();

function unexpected(err) {
    if (err.isBoom) {
        throw err;
    }

    global.logger.error(err);
    throw Boom.badImplementation();
}

export const pushSubscriptionsPlugin = {
    name: 'pushSubscriptionsPlugin',
    version: '1.0.0',
    register: async function (server, options) {
        server.route([
            {
                method: 'GET',
                path: '/push/public-key',
                options: {
                    description: 'The VAPID public key a browser needs to subscribe to push alerts',
                    auth: STORE_KEY,
                    handler: (request, h) => {
                        const vapid = vapidConfig();

                        // 503 rather than 500: the storefront hides the button when push
                        // isn't configured in this environment
                        if (!vapid) {
                            throw Boom.serverUnavailable('Push notifications are not configured');
                        }

                        return h.apiSuccess({ publicKey: vapid.publicKey });
                    }
                }
            },
            {
                method: 'POST',
                path: '/push/subscriptions',
                options: {
                    description: 'Saves (or refreshes the keys of) this browser\'s push subscription',
                    auth: STORE_KEY,
                    validate: {
                        // PushSubscription.toJSON(): expirationTime is allowed and ignored
                        payload: Joi.object({
                            endpoint: ENDPOINT,
                            expirationTime: Joi.any().strip(),
                            keys: Joi.object({
                                p256dh: Joi.string().max(255).required(),
                                auth: Joi.string().max(255).required()
                            }).required()
                        })
                    },
                    handler: async (request, h) => {
                        try {
                            const { endpoint, keys } = request.payload;

                            await request.app.trx('push_subscriptions')
                                .insert({ tenant_id: request.app.tenantId, endpoint, p256dh: keys.p256dh, auth: keys.auth })
                                .onConflict(['tenant_id', 'endpoint'])
                                .merge({ p256dh: keys.p256dh, auth: keys.auth, updated_at: new Date() });

                            return h.apiSuccess({ subscribed: true });
                        }
                        catch (err) {
                            return unexpected(err);
                        }
                    }
                }
            },
            {
                // A POST with a body rather than DELETE ?endpoint=: the endpoint is what lets
                // anyone push to that browser, so it stays out of URLs and access logs
                method: 'POST',
                path: '/push/unsubscribe',
                options: {
                    description: 'Removes this browser\'s push subscription',
                    auth: STORE_KEY,
                    validate: {
                        payload: Joi.object({ endpoint: ENDPOINT })
                    },
                    handler: async (request, h) => {
                        try {
                            await request.app.trx('push_subscriptions').where({ endpoint: request.payload.endpoint }).del();

                            // The same answer whether or not it existed
                            return h.apiSuccess({ unsubscribed: true });
                        }
                        catch (err) {
                            return unexpected(err);
                        }
                    }
                }
            },
            {
                // Admin only (default adminBearer)
                method: 'GET',
                path: '/push/subscriptions/count',
                options: {
                    description: 'Counts this tenant\'s push subscriptions',
                    handler: async (request, h) => {
                        try {
                            const [{ count }] = await request.app.trx('push_subscriptions').count('* as count');
                            return h.apiSuccess({ count: Number(count) });
                        }
                        catch (err) {
                            return unexpected(err);
                        }
                    }
                }
            }
        ]);
    }
};
