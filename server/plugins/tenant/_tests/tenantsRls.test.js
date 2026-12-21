import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import db from '../../../db/knex.js';
import { withTenant } from '../../../db/withTenant.js';
import { createTestTenant } from '../../../utils/testHelpers.js';
import { init } from '../../../index.js';

export const lab = Lab.script();
const { describe, it, before, after } = lab;

// `tenants` is tenant-isolated by RLS (20261211130000_tenants_row_isolation.js). These run on
// the app's restricted connection, the one every request uses, so a query that forgets
// `where id = ?` still can't see another shop's row.
describe('RLS on the tenants table', () => {
    let a;
    let b;

    before({ timeout: 20000 }, async () => {
        a = await createTestTenant({ name: `Tenants RLS A ${Date.now()}` });
        b = await createTestTenant({ name: `Tenants RLS B ${Date.now()}` });
    });

    after({ timeout: 20000 }, async () => {
        await a.cleanup();
        await b.cleanup();
    });

    it('shows a tenant only its own row, even with no filter', async () => {
        const rows = await withTenant(a.tenantId, (trx) => trx('tenants').select('id'));

        expect(rows.map((r) => r.id)).to.equal([a.tenantId]);
    });

    it('hides another tenant\'s row even when asked for it by id', async () => {
        const row = await withTenant(a.tenantId, (trx) => trx('tenants').where({ id: b.tenantId }).first('id'));

        expect(row).to.be.undefined();
    });

    it('shows nothing when no tenant is set', async () => {
        const rows = await db('tenants').select('id');

        expect(rows).to.equal([]);
    });

    it('still lets a tenant update only its own address', async () => {
        const updated = await withTenant(a.tenantId, (trx) => trx('tenants').where({ id: b.tenantId }).update({ address_city: 'Elsewhere' }));

        expect(updated).to.equal(0);
    });
});


describe('PUT /tenant/kitchen-pace', () => {
    let server;
    let shop;

    const adminAuth = (tenantId) => ({ strategy: 'adminBearer', credentials: { tenant_id: tenantId, role: 'owner', is_platform_staff: false } });
    const put = (payload) => server.inject({ method: 'PUT', url: '/api/v1/tenant/kitchen-pace', auth: adminAuth(shop.tenantId), payload });

    before({ timeout: 20000 }, async () => {
        server = await init();
        shop = await createTestTenant({ name: `Kitchen pace ${Date.now()}` });
    });

    after({ timeout: 20000 }, async () => {
        await shop.cleanup();
    });

    it('defaults to a 6-minute bake, one pizza at a time, and saves the owner\'s values', async () => {
        const before = await server.inject({ method: 'GET', url: '/api/v1/tenant', auth: adminAuth(shop.tenantId) });
        expect(before.result.data).to.include({ minutes_per_batch: 6, oven_capacity: 1 });

        const res = await put({ minutes_per_batch: 4, oven_capacity: 3 });
        expect(res.statusCode).to.equal(200);
        expect(res.result.data).to.include({ minutes_per_batch: 4, oven_capacity: 3 });
    });

    it('rejects values out of range', async () => {
        expect((await put({ minutes_per_batch: 0, oven_capacity: 1 })).statusCode).to.equal(400);
        expect((await put({ minutes_per_batch: 6, oven_capacity: 51 })).statusCode).to.equal(400);
    });
});
