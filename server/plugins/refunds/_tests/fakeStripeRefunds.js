// In-memory stand-in for stripeRefunds.js (selloutPizza/specs/008-admin-refunds, research R10).
// Records every call, honours idempotency keys like Stripe does (same key → same refund), and can
// be told to fail the next refund, leave it pending, or report refunds made "in the Stripe
// dashboard" so the webhook sync can be tested without the network.

import { randomUUID } from 'node:crypto';

export function makeFakeStripeRefunds({ amountReceived = {}, prices = {} } = {}) {
    const calls = [];
    const byKey = new Map();
    const refundsByIntent = new Map();
    // stripe_refund_id is unique across the table, so ids must not repeat between runs: a run whose
    // cleanup never ran would otherwise make every later run collide with its leftover rows.
    const run = randomUUID().slice(0, 8);
    let seq = 0;
    let failNext = null;
    let nextStatus = 'succeeded';

    const remember = (paymentIntent, refund) => {
        const list = refundsByIntent.get(paymentIntent) ?? [];
        list.push(refund);
        refundsByIntent.set(paymentIntent, list);
        return refund;
    };

    return {
        calls,

        async createRefund({ paymentIntent, amount, metadata, idempotencyKey }) {
            calls.push({ method: 'createRefund', paymentIntent, amount, metadata, idempotencyKey });

            if (byKey.has(idempotencyKey)) {
                return byKey.get(idempotencyKey);
            }

            if (failNext) {
                const err = failNext;
                failNext = null;
                throw err;
            }

            const refund = remember(paymentIntent, {
                id: `re_fake_${run}_${++seq}`,
                object: 'refund',
                amount,
                payment_intent: paymentIntent,
                status: nextStatus,
                metadata: metadata ?? {},
                created: Math.floor(Date.now() / 1000)
            });
            nextStatus = 'succeeded';
            byKey.set(idempotencyKey, refund);
            return refund;
        },

        async listRefunds(paymentIntent) {
            calls.push({ method: 'listRefunds', paymentIntent });
            return [...(refundsByIntent.get(paymentIntent) ?? [])];
        },

        async amountReceived(paymentIntent) {
            calls.push({ method: 'amountReceived', paymentIntent });
            return amountReceived[paymentIntent];
        },

        async priceUnitAmount(priceId) {
            calls.push({ method: 'priceUnitAmount', priceId });
            return prices[priceId];
        },

        // --- test controls ---

        /** The next createRefund throws this (default: a Stripe-like card error). */
        failNextRefund(err = Object.assign(new Error('Refund failed'), { type: 'StripeInvalidRequestError' })) {
            failNext = err;
        },

        /** The next createRefund comes back with this status instead of succeeded. */
        nextRefundStatus(status) {
            nextStatus = status;
        },

        /** A refund someone made in the Stripe dashboard (no metadata from us). */
        addDashboardRefund(paymentIntent, amount, status = 'succeeded') {
            return remember(paymentIntent, {
                id: `re_fake_${run}_${++seq}`,
                object: 'refund',
                amount,
                payment_intent: paymentIntent,
                status,
                metadata: {},
                created: Math.floor(Date.now() / 1000)
            });
        },

        /** Stripe later changing a refund's status (e.g. to failed). */
        setStatus(refundId, status) {
            for (const list of refundsByIntent.values()) {
                const refund = list.find((r) => r.id === refundId);
                if (refund) refund.status = status;
            }
        },

        /** Clears the call log. */
        reset() {
            calls.length = 0;
        }
    };
}
