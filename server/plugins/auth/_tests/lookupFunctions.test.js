import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import db from '../../../db/knex.js';
import { withTenant } from '../../../db/withTenant.js';
import { createTestTenant, ownerQuery } from '../../../utils/testHelpers.js';
import { sha256Hex } from '../../../utils/utils.js';

export const lab = Lab.script();
const { describe, it, before, after } = lab;

// The pre-tenant lookups (admin user, API key, kitchen station by code or session) go through
// one SECURITY DEFINER function each, returning at most the one matching row with only the
// columns its caller needs (20261211140000_lookup_tables_definer_functions.js).
describe('Tenant lookup functions', () => {
    let a;
    let b;
    const adminId = crypto.randomUUID();
    const sessionToken = crypto.randomBytes(32).toString('base64url');

    before({ timeout: 20000 }, async () => {
        a = await createTestTenant({ name: `Lookup RLS A ${Date.now()}`, withApiKey: true });
        b = await createTestTenant({ name: `Lookup RLS B ${Date.now()}`, withApiKey: true });
        await ownerQuery('admin_users').insert({ id: adminId, tenant_id: a.tenantId, role: 'owner', is_platform_staff: false });

        for(const [tenant, code] of [[a, `LA${Date.now() % 1e8}`], [b, `LB${Date.now() % 1e8}`]]) {
            await ownerQuery('kitchen_stations').insert({
                tenant_id: tenant.tenantId,
                name: 'Pass',
                station_code: code,
                pin_hash: bcrypt.hashSync('4321', 4),
                session_token_hash: tenant === a ? crypto.createHash('sha256').update(sessionToken).digest('hex') : null,
                session_expires_at: tenant === a ? new Date(Date.now() + 60 * 60 * 1000) : null
            });
        }
    });

    after({ timeout: 20000 }, async () => {
        await a.cleanup();
        await b.cleanup();
    });

    it('finds an admin user\'s tenant only by their exact id', async () => {
        const { rows } = await db.raw('select * from app_auth_admin_user(?)', [adminId]);
        expect(rows).to.equal([{ tenant_id: a.tenantId, role: 'owner', is_platform_staff: false }]);

        const none = await db.raw('select * from app_auth_admin_user(?)', [crypto.randomUUID()]);
        expect(none.rows).to.equal([]);
    });

    it('finds an API key\'s tenant only by its exact lookup hash, and never a revoked key', async () => {
        const { rows } = await db.raw('select * from app_auth_api_key(?)', [sha256Hex(a.apiKey)]);
        expect(rows).to.have.length(1);
        expect(rows[0].tenant_id).to.equal(a.tenantId);
        expect(await bcrypt.compare(a.apiKey, rows[0].key_hash)).to.be.true();

        await ownerQuery('tenant_api_keys').where({ tenant_id: b.tenantId }).update({ revoked_at: new Date() });
        const revoked = await db.raw('select * from app_auth_api_key(?)', [sha256Hex(b.apiKey)]);
        expect(revoked.rows).to.equal([]);
    });

    it('finds a kitchen station only by its exact code or live session token', async () => {
        const station = await ownerQuery('kitchen_stations').where({ tenant_id: a.tenantId }).first('station_code');

        const byCode = await db.raw('select * from app_auth_kitchen_station(?)', [station.station_code]);
        expect(byCode.rows).to.have.length(1);
        expect(byCode.rows[0]).to.include({ tenant_id: a.tenantId, name: 'Pass' });

        const hash = crypto.createHash('sha256').update(sessionToken).digest('hex');
        const bySession = await db.raw('select * from app_auth_kitchen_session(?)', [hash]);
        expect(bySession.rows).to.have.length(1);
        expect(bySession.rows[0].tenant_id).to.equal(a.tenantId);
        expect(Object.keys(bySession.rows[0]).sort()).to.equal(['id', 'name', 'tenant_id']);

        const unknown = await db.raw('select * from app_auth_kitchen_session(?)', ['0'.repeat(64)]);
        expect(unknown.rows).to.equal([]);
    });
});


// Step 2 (20261211150000_lookup_tables_close_reads.js): the functions above are the only way in
describe('Lookup tables are closed to direct reads', () => {
    let a;
    let b;

    // A direct read must fail or come back empty, never return rows
    async function readableRows(query) {
        try {
            return (await query).length;
        }
        catch (err) {
            expect(err.code).to.equal('42501'); // insufficient_privilege
            return 0;
        }
    }

    before({ timeout: 20000 }, async () => {
        a = await createTestTenant({ name: `Closed lookups A ${Date.now()}`, withApiKey: true });
        b = await createTestTenant({ name: `Closed lookups B ${Date.now()}`, withApiKey: true });
        await ownerQuery('admin_users').insert({ id: crypto.randomUUID(), tenant_id: a.tenantId, role: 'owner', is_platform_staff: false });

        for(const [tenant, code] of [[a, `CA${Date.now() % 1e8}`], [b, `CB${Date.now() % 1e8}`]]) {
            await ownerQuery('kitchen_stations').insert({ tenant_id: tenant.tenantId, name: 'Pass', station_code: code, pin_hash: bcrypt.hashSync('4321', 4) });
        }
    });

    after({ timeout: 20000 }, async () => {
        await a.cleanup();
        await b.cleanup();
    });

    it('cannot read admin_users or tenant_api_keys, with or without a tenant set', async () => {
        expect(await readableRows(db('admin_users').select('id'))).to.equal(0);
        expect(await readableRows(db('tenant_api_keys').select('tenant_id'))).to.equal(0);
        expect(await readableRows(withTenant(a.tenantId, (trx) => trx('admin_users').select('id')))).to.equal(0);
        expect(await readableRows(withTenant(a.tenantId, (trx) => trx('tenant_api_keys').select('tenant_id')))).to.equal(0);
    });

    it('shows kitchen stations only to their own shop', async () => {
        expect(await readableRows(db('kitchen_stations').select('id'))).to.equal(0);

        const mine = await withTenant(a.tenantId, (trx) => trx('kitchen_stations').select('tenant_id'));
        expect(mine.map((s) => s.tenant_id)).to.equal([a.tenantId]);
    });
});
