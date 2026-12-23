import Joi from 'joi';
import SmsSubscriberController from './SmsSubscriberController.js';
import { getGenericConfig_SEARCH, getGenericConfig_DELETE } from '../../utils/routeUtils.js';

// "We're open" alerts by text. The admin paths are
// the same ones the email list used, so the admin's Subscribers page keeps its endpoints.

const STORE_KEY = { strategies: ['apiKey'] };

// What the storefront showed beside the button, stored as the consent record
const CONSENT_TEXT = Joi.string().trim().min(20).max(600).required();

export const smsSubscribersPlugin = {
    name: 'smsSubscribersPlugin',
    version: '1.0.0',
    register: async function (server, options) {
        const Ctrl = new SmsSubscriberController();

        server.route([
            {
                method: 'POST',
                path: '/subscribers',
                options: {
                    description: 'Signs a phone up for this shop\'s "we\'re open" texts; it\'s confirmed when they reply YES',
                    auth: STORE_KEY,
                    validate: {
                        payload: Joi.object({
                            phone: Joi.string().trim().max(32).required(),
                            consent_text: CONSENT_TEXT
                        })
                    },
                    handler: Ctrl.subscribeHandler
                }
            },

            {
                method: 'POST',
                path: '/subscribers/from-order',
                options: {
                    description: 'Signs up the phone from a paid order, found by its Checkout Session id',
                    auth: STORE_KEY,
                    validate: {
                        payload: Joi.object({
                            session_id: Joi.string().max(255).required(),
                            consent_text: CONSENT_TEXT
                        })
                    },
                    handler: Ctrl.fromOrderHandler
                }
            },

            {
                method: 'POST',
                path: '/sms/inbound',
                options: {
                    description: 'Twilio webhook for texts customers send back (YES, STOP, START)',
                    auth: false,
                    payload: { parse: true, allow: 'application/x-www-form-urlencoded' },
                    plugins: { 'hapi-rate-limit': { enabled: false } },
                    handler: Ctrl.inboundHandler
                }
            },

            {
                method: 'POST',
                path: '/sms/status',
                options: {
                    description: 'Twilio delivery reports for texts we sent (StatusCallback)',
                    auth: false,
                    payload: { parse: true, allow: 'application/x-www-form-urlencoded' },
                    plugins: { 'hapi-rate-limit': { enabled: false } },
                    handler: Ctrl.statusHandler
                }
            },

            // Admin (default adminBearer): the Subscribers page
            getGenericConfig_SEARCH(Ctrl, { path: '/subscribers' }),
            {
                method: 'GET',
                path: '/subscribers/count',
                options: {
                    description: 'Counts this shop\'s confirmed text subscribers',
                    handler: Ctrl.countHandler
                }
            },
            getGenericConfig_DELETE(Ctrl, { path: '/subscriber' })
        ]);
    }
};
