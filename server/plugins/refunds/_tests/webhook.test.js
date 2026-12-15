import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import crypto from 'node:crypto';
import Stripe from 'stripe';
import { init } from '../../../index.js';
import { createTestTenant, deleteTestTenant, ownerQuery } from '../../../utils/testHelpers.js';
import { syncFromStripe } from '../RefundService.js';
import { setStripeRefundClient } from '../stripeRefunds.js';
import { setRefundEmailSender } from '../refundEmails.js';
import { makeFakeStripeRefunds } from './fakeStripeRefunds.js';

export const lab = Lab.script();
const { describe, it, before, after } = lab;

// Refunds Stripe reports (selloutPizza/specs/008-admin-refunds, US4, research R4): made in the
// Stripe dashboard, or our own coming back. Recorded once, kept in step with Stripe's status.

describe('Refunds reported by Stripe (US4)', () => {
    let server;
    let shop;
    let stripe;
    const emails = [];

    const adminAuth = () => ({ strategy: 'adminBearer', credentials: { id: crypto.randomUUID(), email: 'owner@example.com', tenant_id: shop.tenantId, role: 'owner', is_platform_staff: false } });

    async function paidCart({ restocked = 0 } = {}) {
        const [cart] = await ownerQuery('carts').insert({
            tenant_id: shop.tenantId, closed_at: new Date(), sales_tax: 180, paid_subtotal: 2000, paid_total: 2180,
            stripe_payment_intent_id: `pi_test_${crypto.randomUUID().replace(/-/g, '')}`, billing_email: 'jane@example.com', pickup_code: 321
        }).returning('*');
        await ownerQuery('cart_items').insert({
            tenant_id: shop.tenantId, cart_id: cart.id, qty: 1, charged_unit_amount: 2000, restocked_qty: restocked,
            product: { id: shop.product.id, title: 'Margherita', base_price: 2000 }
        });
        return cart;
    }

    const refundsOf = (cartId) => ownerQuery('refunds').where({ cart_id: cartId }).orderBy('created_at');
    const cartState = (cartId) => ownerQuery('carts').where({ id: cartId }).first('refunded_total', 'refund_state');

    before({ timeout: 20000 }, async () => {
        server = await init();
        shop = await createTestTenant({ name: `Refund webhook ${Date.now()}`, withApiKey: true, product: { title: 'Margherita', base_price: 2000 } });
        stripe = makeFakeStripeRefunds();
        setStripeRefundClient(stripe);
        setRefundEmailSender(async (email) => { emails.push(email); });
    });

    after({ timeout: 20000 }, async () => {
        setStripeRefundClient(null);
        setRefundEmailSender(null);
        await ownerQuery('refund_items').where({ tenant_id: shop.tenantId }).del();
        await ownerQuery('refunds').where({ tenant_id: shop.tenantId }).del();
        await deleteTestTenant(shop.tenantId);
        await server.stop();
    });

    it('records a refund made in the Stripe dashboard, with no items, stock change or email', async () => {
        const cart = await paidCart();
        stripe.addDashboardRefund(cart.stripe_payment_intent_id, 500);
        emails.length = 0;

        const result = await syncFromStripe(cart.stripe_payment_intent_id);

        expect(result.handled).to.be.true();
        const [refund] = await refundsOf(cart.id);
        expect(refund).to.include({ kind: 'stripe', source: 'stripe', amount: 500, tax: 41, status: 'succeeded', restocked: false });
        expect(await ownerQuery('refund_items').where({ refund_id: refund.id })).to.equal([]);
        expect(await cartState(cart.id)).to.equal({ refunded_total: 500, refund_state: 'partial' });
        expect(emails).to.equal([]);
    });

    it('records an admin refund once, even when Stripe reports it too', async () => {
        const cart = await paidCart();
        const res = await server.inject({ method: 'POST', url: '/api/v1/cart/refund', auth: adminAuth(), payload: { id: cart.id, kind: 'full', request_id: crypto.randomUUID() } });
        expect(res.statusCode).to.equal(200);

        await syncFromStripe(cart.stripe_payment_intent_id);
        await syncFromStripe(cart.stripe_payment_intent_id);

        const refunds = await refundsOf(cart.id);
        expect(refunds).to.have.length(1);
        expect(refunds[0]).to.include({ id: res.result.data.id, kind: 'full', source: 'admin' });
        expect(await cartState(cart.id)).to.equal({ refunded_total: 2180, refund_state: 'full' });
    });

    it('matches an admin refund by our id when its Stripe id was never saved', async () => {
        const cart = await paidCart();
        const res = await server.inject({ method: 'POST', url: '/api/v1/cart/refund', auth: adminAuth(), payload: { id: cart.id, kind: 'custom', amount: 300, reason: 'Late', request_id: crypto.randomUUID() } });
        await ownerQuery('refunds').where({ id: res.result.data.id }).update({ stripe_refund_id: null });

        await syncFromStripe(cart.stripe_payment_intent_id);

        const refunds = await refundsOf(cart.id);
        expect(refunds).to.have.length(1);
        expect(refunds[0].stripe_refund_id).to.startWith('re_fake_');
        expect(refunds[0].kind).to.equal('custom');
    });

    it('changes nothing when the same refunds are reported again', async () => {
        const cart = await paidCart();
        stripe.addDashboardRefund(cart.stripe_payment_intent_id, 700);

        await syncFromStripe(cart.stripe_payment_intent_id);
        const first = await refundsOf(cart.id);
        await syncFromStripe(cart.stripe_payment_intent_id);
        await syncFromStripe(cart.stripe_payment_intent_id);

        expect(await refundsOf(cart.id)).to.equal(first);
    });

    it('stops counting a refund that Stripe later reports as failed', async () => {
        const cart = await paidCart();
        const dashboard = stripe.addDashboardRefund(cart.stripe_payment_intent_id, 900);
        await syncFromStripe(cart.stripe_payment_intent_id);
        expect(await cartState(cart.id)).to.equal({ refunded_total: 900, refund_state: 'partial' });

        stripe.setStatus(dashboard.id, 'failed');
        await syncFromStripe(cart.stripe_payment_intent_id);

        const [refund] = await refundsOf(cart.id);
        expect(refund.status).to.equal('failed');
        expect(await cartState(cart.id)).to.equal({ refunded_total: 0, refund_state: null });
    });

    it('ignores a payment it doesn\'t know', async () => {
        expect(await syncFromStripe('pi_test_unknown')).to.equal({ handled: false });
        expect(await syncFromStripe(null)).to.equal({ handled: false });
    });

    it('handles a signed refund event through the webhook', async () => {
        const cart = await paidCart();
        const dashboard = stripe.addDashboardRefund(cart.stripe_payment_intent_id, 1000);
        const payload = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, object: 'event', type: 'refund.created', data: { object: dashboard } });
        const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET });

        const res = await server.inject({
            method: 'POST', url: '/api/v1/stripe/webhook', payload,
            headers: { 'stripe-signature': signature, 'content-type': 'application/json' }
        });

        expect(res.statusCode).to.equal(200);
        expect(await refundsOf(cart.id)).to.have.length(1);

        const forged = await server.inject({ method: 'POST', url: '/api/v1/stripe/webhook', payload, headers: { 'stripe-signature': 't=1,v1=bad', 'content-type': 'application/json' } });
        expect(forged.statusCode).to.equal(400);
    });
});
