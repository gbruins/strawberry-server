import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import { init } from '../../../index.js';
import { createTestTenant, ownerQuery } from '../../../utils/testHelpers.js';
import { displayName, excludedEmails } from '../Leaderboard.js';

export const lab = Lab.script();
const { describe, it, before, after } = lab;

const DAY = 24 * 60 * 60 * 1000;

// The storefront's top-customers board (selloutPizza/specs/011-leaderboard)
describe('Leaderboard', () => {
    let server;
    let shop;
    let other;
    const saved = process.env.LEADERBOARD_EXCLUDE_EMAILS;

    const storeHeader = (tenant) => ({ Authorization: `Basic ${Buffer.from(`store:${tenant.apiKey}`).toString('base64')}` });
    const getBoard = (tenant) => server.inject({ method: 'GET', url: '/api/v1/leaderboard', headers: storeHeader(tenant) });

    async function orders(tenant, email, count, { first = null, last = null, daysAgo = 1, ...extra } = {}) {
        for (let i = 0; i < count; i++) {
            await ownerQuery('carts').insert({
                tenant_id: tenant.tenantId,
                closed_at: new Date(Date.now() - (daysAgo * DAY) + i * 1000),
                billing_email: email,
                billing_firstName: first,
                billing_lastName: last,
                billing_phone: '+15555550123',
                ...extra
            });
        }
    }

    before({ timeout: 30000 }, async () => {
        server = await init();
        shop = await createTestTenant({ name: `Leaderboard ${Date.now()}`, withApiKey: true });
        other = await createTestTenant({ name: `Leaderboard other ${Date.now()}`, withApiKey: true });
        process.env.LEADERBOARD_EXCLUDE_EMAILS = 'Owner@Example.com';

        // Same customer under different capitalization and spacing; the newest order's name wins
        await orders(shop, 'ada@example.com', 2, { first: 'ada', last: 'lovelace', daysAgo: 9 });
        await orders(shop, ' ADA@example.com ', 2, { first: 'Ada Mae', last: 'Lovelace', daysAgo: 3 });
        // 3 orders each: Grace got there first, so she ranks above Linus
        await orders(shop, 'grace@example.com', 3, { first: 'Grace', last: 'Hopper', daysAgo: 5 });
        await orders(shop, 'linus@example.com', 3, { first: 'Linus', last: 'Torvalds', daysAgo: 2 });
        // Refunded and unpaid orders don't count, nor does the owner
        await orders(shop, 'linus@example.com', 2, { refund_state: 'full' });
        await orders(shop, 'linus@example.com', 2, { closed_at: null });
        await orders(shop, 'owner@example.com', 9, { first: 'Owner', last: 'Person' });
        // No name on file, and no email at all
        await orders(shop, 'anon@example.com', 1);
        await orders(shop, null, 5, { first: 'Nobody' });
        // Another shop's customers stay off this shop's board
        await orders(other, 'zed@example.com', 20, { first: 'Zed', last: 'Zee' });
    });

    after({ timeout: 20000 }, async () => {
        process.env.LEADERBOARD_EXCLUDE_EMAILS = saved;
        await shop.cleanup();
        await other.cleanup();
        await server.stop();
    });

    it('ranks this shop\'s customers by paid orders, ties going to whoever got there first', async () => {
        const res = await getBoard(shop);

        expect(res.statusCode).to.equal(200);
        expect(res.result.data).to.equal([
            { rank: 1, display_name: 'Ada Mae L.', order_count: 4 },
            { rank: 2, display_name: 'Grace H.', order_count: 3 },
            { rank: 3, display_name: 'Linus T.', order_count: 3 },
            { rank: 4, display_name: null, order_count: 1 }
        ]);
    });

    it('never sends an email, phone or full last name', async () => {
        const body = JSON.stringify((await getBoard(shop)).result);

        expect(body).to.not.include('@');
        expect(body).to.not.include('5555550123');
        expect(body).to.not.include('Lovelace');
    });

    it('shows first name and last initial', () => {
        expect(displayName('greg', 'bruins')).to.equal('Greg B.');
        expect(displayName('  mary-jo  ', ' o\'neil')).to.equal('Mary-Jo O.');
        expect(displayName('Greg', '')).to.equal('Greg');
        expect(displayName(' ', 'Bruins')).to.be.null();
    });

    it('reads the excluded emails case-insensitively', () => {
        expect(excludedEmails({ LEADERBOARD_EXCLUDE_EMAILS: ' A@x.com, ,b@Y.com ' })).to.equal(['a@x.com', 'b@y.com']);
        expect(excludedEmails({})).to.equal([]);
    });
});
