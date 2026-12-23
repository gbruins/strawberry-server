import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import querystring from 'node:querystring';
import { init } from '../../../index.js';
import { createTestTenant, ownerQuery } from '../../../utils/testHelpers.js';
import { setSmsClient } from '../../sms/SmsService.js';
import { replyAction, twilioSignature } from '../smsReplies.js';
import { isQuietHours } from '../openingTexts.js';

export const lab = Lab.script();
const { describe, it, before, after, beforeEach, afterEach } = lab;

const CONSENT = 'Get a text when we open for orders. Msg & data rates may apply. Reply STOP to opt out.';
const INBOUND_URL = 'https://api.example.com/api/v1/sms/inbound';
const STATUS_URL = 'https://api.example.com/api/v1/sms/status';

// "We're open" text signups
describe('SMS subscribers', () => {
    let server;
    let shop;
    let other;
    let texts;
    const savedEnv = {};

    const storeHeader = (tenant) => ({ Authorization: `Basic ${Buffer.from(`store:${tenant.apiKey}`).toString('base64')}` });
    const adminAuth = (tenantId) => ({ strategy: 'adminBearer', credentials: { tenant_id: tenantId, role: 'owner', is_platform_staff: false } });

    const signup = (phone, tenant = shop, headers = {}) => server.inject({
        method: 'POST', url: '/api/v1/subscribers', headers: { ...storeHeader(tenant), ...headers }, payload: { phone, consent_text: CONSENT }
    });

    const reply = (from, body, { signature } = {}) => {
        const params = { From: from, Body: body, To: '+15555550100', MessageSid: 'SM123' };

        return server.inject({
            method: 'POST',
            url: '/api/v1/sms/inbound',
            headers: {
                'content-type': 'application/x-www-form-urlencoded',
                'x-twilio-signature': signature ?? twilioSignature(process.env.TWILIO_AUTH_TOKEN, INBOUND_URL, params)
            },
            payload: querystring.stringify(params)
        });
    };

    // A Twilio delivery report for a text to `to`
    const report = (to, status, errorCode, { signature } = {}) => {
        const params = { To: to, MessageStatus: status, MessageSid: 'SM123', ...(errorCode ? { ErrorCode: String(errorCode) } : {}) };

        return server.inject({
            method: 'POST',
            url: '/api/v1/sms/status',
            headers: {
                'content-type': 'application/x-www-form-urlencoded',
                'x-twilio-signature': signature ?? twilioSignature(process.env.TWILIO_AUTH_TOKEN, STATUS_URL, params)
            },
            payload: querystring.stringify(params)
        });
    };

    const row = (phone, tenant = shop) => ownerQuery('sms_subscribers').where({ tenant_id: tenant.tenantId, phone }).first();

    before({ timeout: 20000 }, async () => {
        for (const k of ['TWILIO_AUTH_TOKEN', 'TWILIO_INBOUND_URL']) {
            savedEnv[k] = process.env[k];
        }
        process.env.TWILIO_AUTH_TOKEN = 'test-auth-token';
        process.env.TWILIO_INBOUND_URL = INBOUND_URL;

        server = await init();
        shop = await createTestTenant({ name: 'Sellout Pizza', withApiKey: true });
        other = await createTestTenant({ name: 'Other Pizza', withApiKey: true });
    });

    beforeEach(() => {
        texts = [];
        setSmsClient({ send: async (msg) => { texts.push(msg); return { sid: 'SM1' }; } });
    });

    afterEach(async () => {
        setSmsClient(null);
        await ownerQuery('sms_subscribers').whereIn('tenant_id', [shop.tenantId, other.tenantId]).del();
    });

    after({ timeout: 20000 }, async () => {
        for (const [k, v] of Object.entries(savedEnv)) {
            if (v === undefined) {
                delete process.env[k];
            }
            else {
                process.env[k] = v;
            }
        }
        await ownerQuery('carts').where({ tenant_id: shop.tenantId }).del();
        await shop.cleanup();
        await other.cleanup();
        await server.stop();
    });

    it('signs a phone up as pending, keeps the consent, and texts the confirmation', async () => {
        const res = await signup('(555) 555-0123', shop, { 'user-agent': 'Test Browser' });

        expect(res.statusCode).to.equal(200);
        expect(res.result.data).to.equal({ status: 'check_texts' });

        const saved = await row('+15555550123');
        expect(saved).to.include({ status: 'pending', source: 'form', consent_text: CONSENT, user_agent: 'Test Browser' });
        expect(saved.confirmation_sent_at).to.be.a.date();
        expect(texts).to.equal([{ to: '+15555550123', body: 'Sellout Pizza: Reply YES to get a text when we open for orders. Msg & data rates may apply. Msg frequency varies. Reply STOP to opt out, HELP for help.' }]);
    });

    it('rejects a number that can\'t be texted', async () => {
        const res = await signup('555-0123');

        expect(res.statusCode).to.equal(400);
        expect(res.result.data.code).to.equal('invalid_phone');
    });

    it('doesn\'t text the same phone again within the cooldown, or an active subscriber at all', async () => {
        await signup('5555550123');
        await signup('5555550123');
        expect(texts).to.have.length(1);

        await ownerQuery('sms_subscribers').where({ phone: '+15555550123' }).update({ status: 'active' });
        const again = await signup('5555550123');

        expect(again.result.data).to.equal({ status: 'check_texts' });
        expect(texts).to.have.length(1);
        expect((await row('+15555550123')).status).to.equal('active');
    });

    it('confirms on YES with the opt-in reply, only for the phone that replied, and only once', async () => {
        await signup('5555550123');
        await signup('5555550199');

        const res = await reply('+15555550123', ' yes! ');

        expect(res.statusCode).to.equal(200);
        expect(res.headers['content-type']).to.include('text/xml');
        expect(res.payload).to.include(`<Message>Sellout Pizza: You're in! We'll text you when we open for orders. Msg &amp; data rates may apply. Msg frequency varies. Reply HELP for help, STOP to opt out.</Message>`);
        expect((await row('+15555550123')).status).to.equal('active');
        expect((await row('+15555550123')).confirmed_at).to.be.a.date();
        expect((await row('+15555550199')).status).to.equal('pending');

        const again = await reply('+15555550123', 'YES');
        expect(again.statusCode).to.equal(200);
        expect(again.payload).to.not.include('<Message>');
    });

    it('opts out on STOP for every shop, and START restores only confirmed signups', async () => {
        await signup('5555550123');
        await signup('5555550123', other);
        await reply('+15555550123', 'YES');
        await signup('5555550177');

        const stop = await reply('+15555550123', 'stop');
        expect(stop.payload).to.not.include('<Message>');
        expect((await row('+15555550123')).status).to.equal('opted_out');
        expect((await row('+15555550123', other)).status).to.equal('opted_out');

        const start = await reply('+15555550123', 'START');
        expect(start.payload).to.not.include('<Message>');
        expect((await row('+15555550123')).status).to.equal('active');

        await reply('+15555550177', 'STOP');
        await reply('+15555550177', 'START');
        expect((await row('+15555550177')).status).to.equal('opted_out');
    });

    it('confirms a pending signup on START (what the site says to text when "Reply YES" never came)', async () => {
        await signup('5555550123');
        await signup('5555550123', other);

        const start = await reply('+15555550123', 'Start');

        expect(start.payload).to.not.include('<Message>');
        expect((await row('+15555550123')).status).to.equal('active');
        expect((await row('+15555550123')).confirmed_at).to.be.a.date();
        expect((await row('+15555550123', other)).status).to.equal('active');
    });

    it('opts a confirmed number out when Twilio reports it unsubscribed (21610), and leaves pending ones', async () => {
        await signup('5555550123');
        await signup('5555550123', other);
        await reply('+15555550123', 'YES');
        await signup('5555550177');

        const res = await report('+15555550123', 'undelivered', 21610);
        expect(res.statusCode).to.equal(204);
        expect((await row('+15555550123')).status).to.equal('opted_out');
        expect((await row('+15555550123')).opted_out_at).to.be.a.date();
        expect((await row('+15555550123', other)).status).to.equal('opted_out');

        await report('+15555550177', 'failed', 21610);
        expect((await row('+15555550177')).status).to.equal('pending');

        // Texting START afterwards brings the confirmed signups back
        await reply('+15555550123', 'START');
        expect((await row('+15555550123')).status).to.equal('active');
    });

    it('ignores delivery reports that aren\'t an opt-out, and forged ones', async () => {
        await signup('5555550123');
        await reply('+15555550123', 'YES');

        expect((await report('+15555550123', 'delivered')).statusCode).to.equal(204);
        expect((await report('+15555550123', 'undelivered', 30003)).statusCode).to.equal(204);
        expect((await report('+15555550123', 'failed', 21610, { signature: 'not-the-signature' })).statusCode).to.equal(403);
        expect((await row('+15555550123')).status).to.equal('active');
    });

    it('ignores a reply with a bad signature, and other words', async () => {
        await signup('5555550123');

        const forged = await reply('+15555550123', 'YES', { signature: 'not-the-signature' });
        expect(forged.statusCode).to.equal(403);

        const chatter = await reply('+15555550123', 'what time do you open?');
        expect(chatter.statusCode).to.equal(200);
        expect((await row('+15555550123')).status).to.equal('pending');
    });

    it('signs up the phone from a paid order, returning only its last four digits', async () => {
        const sessionId = `cs_test_${Date.now()}`;
        await ownerQuery('carts').insert({ tenant_id: shop.tenantId, closed_at: new Date(), stripe_order_id: sessionId, billing_phone: '555 555 0142' });

        const res = await server.inject({
            method: 'POST', url: '/api/v1/subscribers/from-order', headers: storeHeader(shop), payload: { session_id: sessionId, consent_text: CONSENT }
        });

        expect(res.statusCode).to.equal(200);
        expect(res.result.data).to.equal({ status: 'check_texts', phone_last4: '0142' });
        expect(await row('+15555550142')).to.include({ status: 'pending', source: 'order' });

        const unknown = await server.inject({
            method: 'POST', url: '/api/v1/subscribers/from-order', headers: storeHeader(shop), payload: { session_id: 'cs_test_nope', consent_text: CONSENT }
        });
        expect(unknown.statusCode).to.equal(404);
    });

    it('lets the owner list, count and remove subscribers', async () => {
        await signup('5555550123');
        await signup('5555550124');
        await reply('+15555550123', 'YES');

        const list = await server.inject({ method: 'GET', url: '/api/v1/subscribers', auth: adminAuth(shop.tenantId) });
        const count = await server.inject({ method: 'GET', url: '/api/v1/subscribers/count', auth: adminAuth(shop.tenantId) });

        expect(list.result.data.map((s) => s.phone).sort()).to.equal(['+15555550123', '+15555550124']);
        expect(list.result.data[0]).to.not.include(['consent_text', 'ip', 'user_agent']);
        expect(count.result.data).to.equal({ activeCount: 1 });

        const id = (await row('+15555550123')).id;
        await server.inject({ method: 'DELETE', url: `/api/v1/subscriber?id=${id}`, auth: adminAuth(shop.tenantId) });
        expect((await row('+15555550123')).status).to.equal('opted_out');
    });

    it('reads reply keywords loosely', () => {
        expect(replyAction(' Yes. ')).to.equal('confirm');
        expect(replyAction('Unsubscribe')).to.equal('stop');
        expect(replyAction('start')).to.equal('start');
        expect(replyAction('yes please')).to.be.null();
    });

    it('keeps texts to 8am-8pm in the shop\'s time zone', () => {
        expect(isQuietHours(new Date('2026-12-20T19:00:00Z'), 'America/Chicago')).to.be.false();
        expect(isQuietHours(new Date('2026-12-21T02:30:00Z'), 'America/Chicago')).to.be.true();
        expect(isQuietHours(new Date('2026-12-20T13:30:00Z'), 'America/Chicago')).to.be.true();
    });
});
