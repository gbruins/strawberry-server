import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import crypto from 'node:crypto';
import Stripe from 'stripe';
import { init } from '../../../index.js';
import { createTestTenant, deleteTestTenant, ownerQuery } from '../../../utils/testHelpers.js';
import { syncFromStripe } from '../RefundService.js';
import { setRefundEmailSender } from '../refundEmails.js';

export const lab = Lab.script();
const { describe, it, before, after } = lab;

// specs/008-admin-refunds T033: one refund through Stripe for real, in test mode. Opt-in because
// it reaches Stripe: STRIPE_E2E=1 npm test -- server/plugins/refunds/_tests/stripeLive.test.js
const enabled = process.env.STRIPE_E2E === '1' && (process.env.STRIPE_SECRET_KEY || '').startsWith('sk_test_');

describe('Refunds against Stripe test mode', { skip: !enabled }, () => {
    let server;
    let shop;
    let intent;

    before({ timeout: 30000 }, async () => {
        server = await init();
        setRefundEmailSender(async () => {});
        shop = await createTestTenant({ name: `Refund live ${Date.now()}`, product: { title: 'Margherita', base_price: 2000 } });

        // A real, paid test-mode payment: 2 × $20.00 + $3.60 tax
        intent = await new Stripe(process.env.STRIPE_SECRET_KEY).paymentIntents.create({
            amount: 4360, currency: 'usd', payment_method: 'pm_card_visa', payment_method_types: ['card'], confirm: true
        });
    });

    after({ timeout: 20000 }, async () => {
        setRefundEmailSender(null);
        if (shop) await deleteTestTenant(shop.tenantId);
        await server?.stop();
    });

    it('refunds one pizza through Stripe for exactly the amount recorded, and syncing adds nothing', { timeout: 60000 }, async () => {
        expect(intent.status).to.equal('succeeded');

        const [cart] = await ownerQuery('carts').insert({
            tenant_id: shop.tenantId, closed_at: new Date(), sales_tax: 360, paid_subtotal: 4000, paid_total: 4360,
            stripe_payment_intent_id: intent.id, pickup_code: 500
        }).returning('*');
        const [item] = await ownerQuery('cart_items').insert({
            tenant_id: shop.tenantId, cart_id: cart.id, qty: 2, charged_unit_amount: 2000, product: { id: shop.product.id, title: 'Margherita', base_price: 2000 }
        }).returning('*');

        const res = await server.inject({
            method: 'POST', url: '/api/v1/cart/refund',
            auth: { strategy: 'adminBearer', credentials: { id: crypto.randomUUID(), tenant_id: shop.tenantId, role: 'owner', is_platform_staff: false } },
            payload: { id: cart.id, kind: 'items', items: [{ cart_item_id: item.id, qty: 1 }], request_id: crypto.randomUUID() }
        });

        expect(res.statusCode).to.equal(200);
        expect(res.result.data.amount).to.equal(2180);   // $20.00 + half the $3.60 tax

        const stripeRefund = await new Stripe(process.env.STRIPE_SECRET_KEY).refunds.retrieve(res.result.data.stripe_refund_id);
        expect(stripeRefund.amount).to.equal(2180);
        expect(stripeRefund.metadata.refund_id).to.equal(res.result.data.id);

        await syncFromStripe(intent.id);
        expect(await ownerQuery('refunds').where({ cart_id: cart.id }).count('* as n').first()).to.equal({ n: '1' });
    });
});
