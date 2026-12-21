import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import { init } from '../../../index.js';
import { createTestTenant, ownerQuery } from '../../../utils/testHelpers.js';
import { setWebPushClient } from '../webPushClient.js';
import { makeFakeWebPush } from './fakeWebPush.js';
import { setSmsClient } from '../../sms/SmsService.js';
import { setNotifyClock } from '../../notifications/NotificationController.js';

export const lab = Lab.script();
const { describe, it, before, after, afterEach } = lab;

const basic = (apiKey) => ({ Authorization: `Basic ${Buffer.from(`store:${apiKey}`).toString('base64')}` });
const admin = (tenantId) => ({ strategy: 'adminBearer', credentials: { tenant_id: tenantId, role: 'owner', is_platform_staff: false } });

const subscription = (n, keys = {}) => ({
    endpoint: `https://push.example.com/send/${n}`,
    expirationTime: null,
    keys: { p256dh: 'BP256dh-key', auth: 'auth-secret', ...keys }
});

describe('Push subscriptions', () => {
    let server;
    let tenantA;
    let tenantB;
    const savedEnv = {};

    before({ timeout: 20000 }, async () => {
        for (const k of ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY']) {
            savedEnv[k] = process.env[k];
        }

        server = await init();
        tenantA = await createTestTenant({ name: 'Push tenant A', withApiKey: true });
        tenantB = await createTestTenant({ name: 'Push tenant B', withApiKey: true });
    });

    after({ timeout: 10000 }, async () => {
        for (const [k, v] of Object.entries(savedEnv)) {
            if (v === undefined) {
                delete process.env[k];
            }
            else {
                process.env[k] = v;
            }
        }

        await tenantA.cleanup();
        await tenantB.cleanup();
        await server.stop();
    });

    afterEach(async () => {
        setWebPushClient(null);
        await ownerQuery('push_subscriptions').whereIn('tenant_id', [tenantA.tenantId, tenantB.tenantId]).del();
    });

    describe('GET /push/public-key', () => {
        it('returns the VAPID public key to a store key', async () => {
            process.env.VAPID_PUBLIC_KEY = 'public-key';
            process.env.VAPID_PRIVATE_KEY = 'private-key';

            const res = await server.inject({ method: 'GET', url: '/api/v1/push/public-key', headers: basic(tenantA.apiKey) });

            expect(res.statusCode).to.equal(200);
            expect(res.result.data).to.equal({ publicKey: 'public-key' });
        });

        it('is 503 when push is not configured', async () => {
            delete process.env.VAPID_PUBLIC_KEY;

            const res = await server.inject({ method: 'GET', url: '/api/v1/push/public-key', headers: basic(tenantA.apiKey) });

            expect(res.statusCode).to.equal(503);
        });

        it('needs a store key', async () => {
            const res = await server.inject({ method: 'GET', url: '/api/v1/push/public-key' });

            expect(res.statusCode).to.equal(401);
        });
    });

    describe('POST /push/subscriptions', () => {
        it('saves a subscription for the key\'s tenant, and a repeat refreshes its keys instead of duplicating it', { timeout: 15000 }, async () => {
            const first = await server.inject({ method: 'POST', url: '/api/v1/push/subscriptions', headers: basic(tenantA.apiKey), payload: subscription(1) });
            expect(first.statusCode).to.equal(200);

            const again = await server.inject({ method: 'POST', url: '/api/v1/push/subscriptions', headers: basic(tenantA.apiKey), payload: subscription(1, { auth: 'new-auth' }) });
            expect(again.statusCode).to.equal(200);

            const rows = await ownerQuery('push_subscriptions').where({ tenant_id: tenantA.tenantId });
            expect(rows.length).to.equal(1);
            expect(rows[0].endpoint).to.equal('https://push.example.com/send/1');
            expect(rows[0].auth).to.equal('new-auth');
        });

        it('keeps the same browser separately for each tenant', { timeout: 15000 }, async () => {
            await server.inject({ method: 'POST', url: '/api/v1/push/subscriptions', headers: basic(tenantA.apiKey), payload: subscription(1) });
            await server.inject({ method: 'POST', url: '/api/v1/push/subscriptions', headers: basic(tenantB.apiKey), payload: subscription(1) });

            expect((await ownerQuery('push_subscriptions').where({ tenant_id: tenantA.tenantId })).length).to.equal(1);
            expect((await ownerQuery('push_subscriptions').where({ tenant_id: tenantB.tenantId })).length).to.equal(1);
        });

        it('rejects a non-https endpoint and missing keys', async () => {
            const http = await server.inject({ method: 'POST', url: '/api/v1/push/subscriptions', headers: basic(tenantA.apiKey), payload: { ...subscription(1), endpoint: 'http://push.example.com/x' } });
            const noKeys = await server.inject({ method: 'POST', url: '/api/v1/push/subscriptions', headers: basic(tenantA.apiKey), payload: { endpoint: 'https://push.example.com/x' } });

            expect(http.statusCode).to.equal(400);
            expect(noKeys.statusCode).to.equal(400);
        });

        it('needs a store key', async () => {
            const res = await server.inject({ method: 'POST', url: '/api/v1/push/subscriptions', payload: subscription(1) });

            expect(res.statusCode).to.equal(401);
        });
    });

    describe('POST /push/unsubscribe', () => {
        it('removes only the key\'s own tenant\'s row, and answers the same for an unknown endpoint', { timeout: 15000 }, async () => {
            await server.inject({ method: 'POST', url: '/api/v1/push/subscriptions', headers: basic(tenantA.apiKey), payload: subscription(1) });
            await server.inject({ method: 'POST', url: '/api/v1/push/subscriptions', headers: basic(tenantB.apiKey), payload: subscription(1) });

            const res = await server.inject({ method: 'POST', url: '/api/v1/push/unsubscribe', headers: basic(tenantA.apiKey), payload: { endpoint: subscription(1).endpoint } });
            expect(res.statusCode).to.equal(200);

            expect((await ownerQuery('push_subscriptions').where({ tenant_id: tenantA.tenantId })).length).to.equal(0);
            expect((await ownerQuery('push_subscriptions').where({ tenant_id: tenantB.tenantId })).length).to.equal(1);

            const unknown = await server.inject({ method: 'POST', url: '/api/v1/push/unsubscribe', headers: basic(tenantA.apiKey), payload: { endpoint: 'https://push.example.com/nope' } });
            expect(unknown.statusCode).to.equal(200);
        });
    });

    describe('POST /services/notify with push subscriptions', () => {
        let service;

        before(async () => {
            [service] = await ownerQuery('service').insert({
                tenant_id: tenantA.tenantId,
                start_at: new Date(Date.now() + 60 * 60 * 1000),
                end_at: new Date(Date.now() + 4 * 60 * 60 * 1000),
                inventory_count: 50
            }).returning('*');
        });

        after(async () => {
            await ownerQuery('notification_sends').where({ tenant_id: tenantA.tenantId }).del();
            await ownerQuery('service').where({ tenant_id: tenantA.tenantId }).del();
        });

        const notify = () => server.inject({ method: 'POST', url: `/api/v1/services/notify?id=${service.id}`, auth: admin(tenantA.tenantId) });

        it('pushes to the tenant\'s subscriptions only, deletes gone ones, and records the push count', { timeout: 20000 }, async () => {
            await ownerQuery('push_subscriptions').insert([
                { tenant_id: tenantA.tenantId, ...flat(subscription(1)) },
                { tenant_id: tenantA.tenantId, ...flat(subscription(2)) },
                { tenant_id: tenantA.tenantId, ...flat(subscription(3)) },
                { tenant_id: tenantB.tenantId, ...flat(subscription(4)) }
            ]);

            const fake = makeFakeWebPush({ [subscription(2).endpoint]: 410, [subscription(3).endpoint]: 500 });
            setWebPushClient(fake);

            const res = await notify();

            expect(res.statusCode).to.equal(200);
            expect(res.result.data).to.equal({ sent: true, smsCount: 0, pushCount: 1 });

            expect(fake.calls.map((c) => c.subscription.endpoint).sort()).to.equal([1, 2, 3].map((n) => subscription(n).endpoint));
            expect(fake.calls[0].payload.title).to.equal('Push tenant A is open');
            expect(fake.calls[0].payload.tag).to.equal(`opening-${service.id}`);

            const left = await ownerQuery('push_subscriptions').where({ tenant_id: tenantA.tenantId }).orderBy('endpoint');
            expect(left.map((r) => r.endpoint)).to.equal([subscription(1).endpoint, subscription(3).endpoint]);
            expect(left[0].last_sent_at).to.be.a.date();
            expect(left[1].last_sent_at).to.equal(null);

            const [send] = await ownerQuery('notification_sends').where({ service_id: service.id });
            expect(send.sms_count).to.equal(0);
            expect(send.push_count).to.equal(1);
        });

        it('is 502 and keeps no record when every push fails and there are no text subscribers', { timeout: 20000 }, async () => {
            await ownerQuery('notification_sends').where({ service_id: service.id }).del();
            await ownerQuery('push_subscriptions').insert({ tenant_id: tenantA.tenantId, ...flat(subscription(1)) });
            setWebPushClient(makeFakeWebPush({ [subscription(1).endpoint]: 500 }));

            const res = await notify();

            expect(res.statusCode).to.equal(502);
            expect((await ownerQuery('notification_sends').where({ service_id: service.id })).length).to.equal(0);
        });

        it('treats only-expired subscriptions as nobody to notify, and still deletes them', { timeout: 20000 }, async () => {
            await ownerQuery('notification_sends').where({ service_id: service.id }).del();
            await ownerQuery('push_subscriptions').insert({ tenant_id: tenantA.tenantId, ...flat(subscription(1)) });
            setWebPushClient(makeFakeWebPush({ [subscription(1).endpoint]: 404 }));

            const res = await notify();

            expect(res.statusCode).to.equal(200);
            expect(res.result.data).to.equal({ sent: true, smsCount: 0, pushCount: 0 });
            expect((await ownerQuery('push_subscriptions').where({ tenant_id: tenantA.tenantId })).length).to.equal(0);
        });

        it('still texts when every push fails', { timeout: 20000 }, async () => {
            await ownerQuery('notification_sends').where({ service_id: service.id }).del();
            await ownerQuery('sms_subscribers').insert({ tenant_id: tenantA.tenantId, phone: '+15555550123', status: 'active', source: 'form', consent_text: 'Text me when you open, please and thanks' });
            await ownerQuery('push_subscriptions').insert({ tenant_id: tenantA.tenantId, ...flat(subscription(1)) });
            setWebPushClient(makeFakeWebPush({ [subscription(1).endpoint]: 500 }));
            setSmsClient({ send: async () => ({ sid: 'SM1' }) });
            // Midday in every US time zone, so quiet hours don't apply
            setNotifyClock(() => new Date('2026-12-20T19:00:00Z'));

            try {
                const res = await notify();

                expect(res.statusCode).to.equal(200);
                expect(res.result.data).to.equal({ sent: true, smsCount: 1, pushCount: 0 });
            }
            finally {
                setSmsClient(null);
                setNotifyClock(null);
                await ownerQuery('sms_subscribers').where({ tenant_id: tenantA.tenantId }).del();
            }
        });
    });
});

function flat({ endpoint, keys }) {
    return { endpoint, p256dh: keys.p256dh, auth: keys.auth };
}
