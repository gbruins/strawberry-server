import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import { init } from '../../../index.js';
import { createTestTenant, ownerQuery } from '../../../utils/testHelpers.js';
import { alertText, setKitchenAlertSenders } from '../kitchenAlerts.js';
import { SmsError, TWILIO_OPTED_OUT } from '../../sms/SmsService.js';

export const lab = Lab.script();
const { describe, it, before, after, beforeEach } = lab;

const HOUR = 60 * 60 * 1000;

// Order alerts as a ticket moves: text first, email as fallback,
// once per stage, after the response
describe('Kitchen order alerts', () => {
    let server;
    let shop;
    let token;
    let service;
    let texts;
    let emails;
    let smsFails;

    const adminAuth = (tenantId) => ({ strategy: 'adminBearer', credentials: { tenant_id: tenantId, role: 'owner', is_platform_staff: false } });

    const move = (cart, status) => server.inject({
        method: 'PUT',
        url: '/api/v1/cart/kitchen-status',
        headers: { Authorization: `Bearer ${token}` },
        payload: { id: cart.id, kitchen_status: status }
    });

    // Alerts go out after the response
    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

    async function order(extra = {}) {
        const [cart] = await ownerQuery('carts').insert({
            tenant_id: shop.tenantId,
            service_id: service.id,
            closed_at: new Date(),
            pickup_code: 7,
            kitchen_status: 'queued',
            kitchen_status_updated_at: new Date(),
            billing_phone: '(555) 555-0123',
            billing_email: 'ada@example.com',
            ...extra
        }).returning('*');

        await ownerQuery('cart_items').insert({
            tenant_id: shop.tenantId,
            cart_id: cart.id,
            qty: 1,
            product: { id: shop.product.id, title: 'Cheese', base_price: 2000 }
        });

        return cart;
    }

    before({ timeout: 20000 }, async () => {
        server = await init();
        shop = await createTestTenant({ name: `Kitchen alerts ${Date.now()}`, product: { title: 'Cheese', base_price: 2000 } });
        await ownerQuery('tenants').where({ id: shop.tenantId }).update({ name: 'Sellout Pizza', address_line1: '1 Oven Way', address_city: 'Portland', minutes_per_batch: 6 });

        const station = await server.inject({ method: 'POST', url: '/api/v1/kitchen/stations', auth: adminAuth(shop.tenantId), payload: { name: 'Pass', pin: '4321' } });
        const login = await server.inject({ method: 'POST', url: '/api/v1/kitchen/session', payload: { station_code: station.result.data.station_code, pin: '4321' } });
        token = login.result.data.station_session_token;

        [service] = await ownerQuery('service').insert({
            tenant_id: shop.tenantId,
            start_at: new Date(Date.now() - HOUR),
            end_at: new Date(Date.now() + 2 * HOUR),
            inventory_count: 20,
            max_per_order: 4
        }).returning('*');
    });

    beforeEach(() => {
        texts = [];
        emails = [];
        smsFails = null;
        setKitchenAlertSenders({
            sms: async (msg) => {
                if (smsFails) {
                    throw smsFails;
                }
                texts.push(msg);
            },
            email: async (msg) => { emails.push(msg); }
        });
    });

    after({ timeout: 20000 }, async () => {
        setKitchenAlertSenders(null);
        await ownerQuery('cart_items').where({ tenant_id: shop.tenantId }).del();
        await ownerQuery('carts').where({ tenant_id: shop.tenantId }).del();
        await ownerQuery('service').where({ tenant_id: shop.tenantId }).del();
        await shop.cleanup();
        await server.stop();
    });

    it('texts when the order goes in the oven, with the wait, and again when it is ready', async () => {
        // (the fake client sees the text before SmsService swaps the dash for a plain one)
        const cart = await order();

        expect((await move(cart, 'in_progress')).statusCode).to.equal(200);
        await settle();
        expect((await move(cart, 'completed')).statusCode).to.equal(200);
        await settle();

        expect(texts).to.have.length(2);
        expect(texts[0].to).to.equal('(555) 555-0123');
        expect(texts[0].body).to.equal('Sellout Pizza: Your order is in the oven! Show this code at pickup: 7. Ready in about 5–10 minutes. Head over now so it\'s hot when you get here. Pick up at 1 Oven Way, Portland. Reply STOP to opt out.');
        expect(texts[1].body).to.equal('Sellout Pizza: Your order is ready! Show this code at pickup: 7. Come grab it while it\'s hot.');
        expect(emails).to.equal([]);
    });

    it('never alerts a stage twice, even when the ticket goes back and forward', async () => {
        const cart = await order();

        await move(cart, 'in_progress');
        await move(cart, 'queued');
        await move(cart, 'in_progress');
        await move(cart, 'completed');
        await move(cart, 'in_progress');
        await move(cart, 'completed');
        await settle();

        expect(texts.map((t) => t.body.includes('in the oven'))).to.equal([true, false]);
    });

    it('emails instead when there is no phone', async () => {
        const cart = await order({ billing_phone: null });

        await move(cart, 'in_progress');
        await settle();

        expect(texts).to.equal([]);
        expect(emails).to.have.length(1);
        expect(emails[0]).to.include({ stage: 'oven', billingEmail: 'ada@example.com', pickupCode: 7, tenantName: 'Sellout Pizza', waitMinutes: 6 });
    });

    it('emails instead when the customer opted out of texts or Twilio fails', async () => {
        smsFails = new SmsError('Attempt to send to unsubscribed recipient', { code: TWILIO_OPTED_OUT });
        const optedOut = await order();
        await move(optedOut, 'in_progress');
        await settle();

        smsFails = new Error('Twilio is down');
        await move(optedOut, 'completed');
        await settle();

        expect(texts).to.equal([]);
        expect(emails.map((e) => e.stage)).to.equal(['oven', 'ready']);
    });

    it('keeps the status change when both text and email fail', async () => {
        smsFails = new Error('Twilio is down');
        setKitchenAlertSenders({ sms: async () => { throw smsFails; }, email: async () => { throw new Error('Postmark is down'); } });
        const cart = await order();

        expect((await move(cart, 'in_progress')).statusCode).to.equal(200);
        await settle();

        expect((await ownerQuery('carts').where({ id: cart.id }).first('kitchen_status')).kitchen_status).to.equal('in_progress');
    });

    it('leaves the wait out of the text when there is no estimate, and the address when there is none', () => {
        expect(alertText({ stage: 'oven', tenantName: 'Sellout Pizza', pickupCode: 3, waitMinutes: null, tenantAddress: {} }))
            .to.equal('Sellout Pizza: Your order is in the oven! Show this code at pickup: 3. Head over now so it\'s hot when you get here. Reply STOP to opt out.');
    });
});
