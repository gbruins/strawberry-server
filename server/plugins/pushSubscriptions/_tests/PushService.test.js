import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
import { createECDH, randomBytes } from 'node:crypto';
import { openingPushPayload, sendPush } from '../PushService.js';
import { setWebPushClient } from '../webPushClient.js';
import { makeFakeWebPush } from './fakeWebPush.js';

export const lab = Lab.script();
const { describe, it, afterEach } = lab;

// No database: these cover the payload and the send loop only

const sub = (n) => ({
    id: `id-${n}`,
    endpoint: `https://push.example.com/${n}`,
    p256dh: 'p256dh',
    auth: 'auth'
});

describe('PushService', () => {
    afterEach(() => setWebPushClient(null));

    it('words the payload like the opening email and tags it by service', () => {
        const payload = openingPushPayload({
            service: { id: 's1', start_at: '2026-12-19T01:00:00Z', end_at: '2026-12-19T04:00:00Z', notes: 'Cash only' },
            tenant: { name: 'Sellout Pizza', timezone: 'America/Los_Angeles' }
        });

        expect(payload.title).to.equal('Sellout Pizza is open');
        expect(payload.body).to.equal('Friday, December 18 at 5:00 PM PST – 8:00 PM PST\nCash only');
        expect(payload.url).to.equal('/');
        expect(payload.tag).to.equal('opening-s1');
    });

    it('sends to every subscription and reports success, failure and gone separately, in order', async () => {
        const fake = makeFakeWebPush({
            'https://push.example.com/2': 410,
            'https://push.example.com/3': 500,
            'https://push.example.com/4': 404
        });
        setWebPushClient(fake);

        const results = await sendPush({ subscriptions: [1, 2, 3, 4, 5].map(sub), payload: { title: 'x' } });

        expect(results.map((r) => [r.id, r.success, r.gone])).to.equal([
            ['id-1', true, false],
            ['id-2', false, true],
            ['id-3', false, false],
            ['id-4', false, true],
            ['id-5', true, false]
        ]);
        expect(fake.calls.length).to.equal(5);
        expect(fake.calls[0].subscription).to.equal({ endpoint: 'https://push.example.com/1', keys: { p256dh: 'p256dh', auth: 'auth' } });
        expect(fake.calls[0].payload).to.equal({ title: 'x' });
        expect(fake.calls[0].options.urgency).to.equal('high');
        expect(fake.calls[0].options.timeout).to.be.a.number();
    });

    it('handles more subscriptions than its concurrency limit', async () => {
        setWebPushClient(makeFakeWebPush());

        const results = await sendPush({ subscriptions: Array.from({ length: 37 }, (_, i) => sub(i)), payload: {} });

        expect(results.length).to.equal(37);
        expect(results.every((r) => r.success)).to.equal(true);
    });

    // A check of the real library with a real browser-shaped subscription, offline: the
    // payload encrypts and the request carries VAPID auth for the push service's origin
    it('builds an encrypted, VAPID-signed request with the real web-push library', () => {
        const vapid = generateVAPIDKeys();
        const browserKey = createECDH('prime256v1');
        browserKey.generateKeys();

        const details = generateRequestDetails(
            {
                endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
                keys: { p256dh: browserKey.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') }
            },
            JSON.stringify({ title: 'Sellout Pizza is open' }),
            { vapidDetails: { subject: 'https://www.selloutpizza.com', ...vapid }, TTL: 60, urgency: 'high' }
        );

        expect(details.method).to.equal('POST');
        expect(details.headers.Authorization).to.startWith('vapid t=');
        expect(details.headers['Content-Encoding']).to.equal('aes128gcm');
        expect(details.headers.Urgency).to.equal('high');
        expect(details.body.length).to.be.above(0);
    });
});
