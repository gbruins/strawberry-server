import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import { init } from '../../../index.js';
import { createTestTenant, suspendTenant, ownerQuery } from '../../../utils/testHelpers.js';
import { setSmsClient, SmsError, TWILIO_OPTED_OUT } from '../../sms/SmsService.js';
import { setNotifyClock } from '../NotificationController.js';

export const lab = Lab.script();
const { describe, it, before, after, beforeEach, afterEach } = lab;

const CONSENT = 'Get a text when we open for orders. Reply STOP to opt out.';

// POST /services/notify: "we're open" by text to confirmed subscribers
// (selloutPizza/specs/012-sms-opening-alerts). Push is covered in pushSubscriptions' tests.
describe('POST /api/v1/services/notify', () => {
    let server;
    let tenant;
    let service;
    let texts;
    let failFor;

    const adminAuth = (tenantId) => ({ strategy: 'adminBearer', credentials: { tenant_id: tenantId, role: 'owner', is_platform_staff: false } });
    const notify = (id = service.id) => server.inject({ method: 'POST', url: `/api/v1/services/notify?id=${id}`, auth: adminAuth(tenant.tenantId) });

    const subscribe = (rows) => ownerQuery('sms_subscribers').insert(rows.map(([phone, status]) => ({
        tenant_id: tenant.tenantId, phone, status, source: 'form', consent_text: CONSENT
    })));

    before({ timeout: 20000 }, async () => {
        process.env.STOREFRONT_URL ||= 'http://localhost:5173';

        server = await init();
        tenant = await createTestTenant({ name: 'Notify test tenant' });
        await ownerQuery('tenants').where({ id: tenant.tenantId }).update({ timezone: 'America/Chicago' });

        [service] = await ownerQuery('service').insert({
            tenant_id: tenant.tenantId,
            start_at: '2026-12-20T23:00:00Z',
            end_at: '2026-12-21T02:00:00Z',
            inventory_count: 50
        }).returning('*');
    });

    beforeEach(() => {
        texts = [];
        failFor = {};
        setSmsClient({
            send: async (msg) => {
                if (failFor[msg.to]) {
                    throw failFor[msg.to];
                }
                texts.push(msg);
                return { sid: 'SM1' };
            }
        });
        // 1pm in Chicago
        setNotifyClock(() => new Date('2026-12-20T19:00:00Z'));
    });

    afterEach(async () => {
        setSmsClient(null);
        setNotifyClock(null);
        await ownerQuery('sms_subscribers').where({ tenant_id: tenant.tenantId }).del();
        await ownerQuery('notification_sends').where({ tenant_id: tenant.tenantId }).del();
    });

    after({ timeout: 10000 }, async () => {
        await ownerQuery('service').where({ tenant_id: tenant.tenantId }).del();
        await tenant.cleanup();
        await server.stop();
    });

    it('succeeds with no record when there are no subscribers', async () => {
        const res = await notify();

        expect(res.statusCode).to.equal(200);
        expect(res.result.data).to.equal({ sent: true, smsCount: 0, pushCount: 0 });
        expect(await ownerQuery('notification_sends').where({ service_id: service.id })).to.have.length(0);
    });

    it('texts only confirmed subscribers, records the send, and allows a resend', async () => {
        await subscribe([['+15555550101', 'active'], ['+15555550102', 'active'], ['+15555550103', 'pending'], ['+15555550104', 'opted_out']]);

        const first = await notify();

        expect(first.statusCode).to.equal(200);
        expect(first.result.data).to.equal({ sent: true, smsCount: 2, pushCount: 0 });
        expect(texts.map((t) => t.to).sort()).to.equal(['+15555550101', '+15555550102']);
        expect(texts[0].body).to.equal('Notify test tenant is open Sunday, December 20 at 5:00 PM CST - 8:00 PM CST! Order at localhost - pizzas are limited. Reply STOP to opt out.');

        const [send] = await ownerQuery('notification_sends').where({ service_id: service.id });
        expect(send.sms_count).to.equal(2);

        const getRes = await server.inject({ method: 'GET', url: `/api/v1/service?id=${service.id}`, auth: adminAuth(tenant.tenantId) });
        expect(getRes.result.data.last_notified_at).to.exist();

        await notify();
        expect(await ownerQuery('notification_sends').where({ service_id: service.id })).to.have.length(2);
    });

    it('marks a number Twilio says opted out, and still counts the rest', async () => {
        await subscribe([['+15555550101', 'active'], ['+15555550102', 'active']]);
        failFor['+15555550102'] = new SmsError('unsubscribed', { code: TWILIO_OPTED_OUT });

        const res = await notify();

        expect(res.result.data.smsCount).to.equal(1);
        expect((await ownerQuery('sms_subscribers').where({ phone: '+15555550102' }).first()).status).to.equal('opted_out');
    });

    it('is 502 with no record when every text fails', async () => {
        await subscribe([['+15555550101', 'active']]);
        failFor['+15555550101'] = new Error('Twilio is down');

        const res = await notify();

        expect(res.statusCode).to.equal(502);
        expect(await ownerQuery('notification_sends').where({ service_id: service.id })).to.have.length(0);
    });

    it('refuses to text outside 8am-8pm in the shop\'s time zone', async () => {
        await subscribe([['+15555550101', 'active']]);
        // 9pm in Chicago
        setNotifyClock(() => new Date('2026-12-21T03:00:00Z'));

        const res = await notify();

        expect(res.statusCode).to.equal(409);
        expect(res.result.data.code).to.equal('quiet_hours');
        expect(texts).to.equal([]);
    });

    it('rejects a notify attempt for a suspended tenant', async () => {
        await suspendTenant(tenant.tenantId);

        try {
            expect((await notify()).statusCode).to.equal(403);
        }
        finally {
            await ownerQuery('tenants').where({ id: tenant.tenantId }).update({ status: 'active' });
        }
    });

    it('refuses to notify for a service with no scheduled start time', async () => {
        const [draft] = await ownerQuery('service').insert({ tenant_id: tenant.tenantId, inventory_count: 10 }).returning('*');
        await subscribe([['+15555550101', 'active']]);

        expect((await notify(draft.id)).statusCode).to.equal(400);
        expect(texts).to.equal([]);

        await ownerQuery('service').where({ id: draft.id }).del();
    });
});
