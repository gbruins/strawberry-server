import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import db from '../../../db/knex.js';
import { withTenant } from '../../../db/withTenant.js';
import { createTestTenant } from '../../../utils/testHelpers.js';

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
