import Stripe from 'stripe';

// The few Stripe calls refunds need (selloutPizza/specs/008-admin-refunds, research R2/R4),
// behind one swappable client so tests can use an in-memory fake (_tests/fakeStripeRefunds.js)
// and force failures, pending refunds and duplicate events. Same pattern as
// setProductImageStorage in products/ProductImageStorage.js.

let _stripe = null;
const stripe = () => (_stripe ??= new Stripe(process.env.STRIPE_SECRET_KEY));

export const realStripeRefunds = {
    /**
     * Refunds `amount` cents of a payment. The idempotency key (our refund row's id) makes a
     * retried call return the same refund instead of refunding again.
     */
    async createRefund({ paymentIntent, amount, metadata, idempotencyKey }) {
        return stripe().refunds.create(
            { payment_intent: paymentIntent, amount, reason: 'requested_by_customer', metadata },
            { idempotencyKey }
        );
    },

    /** Every refund on a payment, all pages. */
    async listRefunds(paymentIntent) {
        const refunds = [];

        for await (const refund of stripe().refunds.list({ payment_intent: paymentIntent, limit: 100 })) {
            refunds.push(refund);
        }

        return refunds;
    },

    /** What the customer actually paid, for orders paid before paid_total was recorded. */
    async amountReceived(paymentIntent) {
        const intent = await stripe().paymentIntents.retrieve(paymentIntent);
        return intent.amount_received;
    },

    /** A Stripe Price's unit amount, for products sold through a stripe_price_id. */
    async priceUnitAmount(priceId) {
        const price = await stripe().prices.retrieve(priceId);
        return price.unit_amount;
    }
};

let _client = realStripeRefunds;

export function getStripeRefundClient() {
    return _client;
}

// Tests swap in a fake; passing nothing restores the real client
export function setStripeRefundClient(impl) {
    _client = impl || realStripeRefunds;
}
