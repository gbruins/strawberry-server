import { sendNotification } from 'web-push';

// The one place that talks to browser push services. Tests swap it with setWebPushClient
// (_tests/fakeWebPush.js), the same way refunds swap Stripe with setStripeRefundClient.

// VAPID identifies this server to the push services. One key pair serves every tenant; the
// public half is handed to storefronts by GET /push/public-key.
export function vapidConfig() {
    const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT } = process.env;

    if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
        return null;
    }

    return {
        publicKey: VAPID_PUBLIC_KEY,
        privateKey: VAPID_PRIVATE_KEY,
        subject: VAPID_SUBJECT || 'https://www.selloutpizza.com'
    };
}

const realWebPush = {
    async send(subscription, payload, options) {
        const vapid = vapidConfig();

        if (!vapid) {
            throw new Error('VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY are not set');
        }

        return sendNotification(subscription, payload, {
            ...options,
            vapidDetails: vapid
        });
    }
};

let _client = realWebPush;

export function getWebPushClient() {
    return _client;
}

export function setWebPushClient(impl) {
    _client = impl || realWebPush;
}
