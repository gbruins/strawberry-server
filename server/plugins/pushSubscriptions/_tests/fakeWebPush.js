// In-memory stand-in for webPushClient.js. Records every send; `respond` maps an endpoint to the
// HTTP status its push service should answer with (201 by default), so tests can make a
// subscription succeed, fail, or be "gone" (404/410) without the network.

export function makeFakeWebPush(respond = {}) {
    const calls = [];

    return {
        calls,

        async send(subscription, payload, options) {
            calls.push({ subscription, payload: JSON.parse(payload), options });

            const statusCode = respond[subscription.endpoint] ?? 201;

            if (statusCode >= 400) {
                const err = new Error(`Received unexpected response code ${statusCode}`);
                err.statusCode = statusCode;
                throw err;
            }

            return { statusCode };
        }
    };
}
