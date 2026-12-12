import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import bcrypt from 'bcryptjs';
import { withTenant } from '../../../db/withTenant.js';
import { createTestTenant, ownerQuery } from '../../../utils/testHelpers.js';
import KitchenStationService from '../KitchenStationService.js';

export const lab = Lab.script();
const { describe, it, before, after } = lab;

// Station codes are random and unique across all shops. A clash with another shop's code must
// be retried inside the request's transaction without aborting it.
describe('Kitchen station code collisions', () => {
    const svc = new KitchenStationService();
    let shop;
    let other;
    const taken = `T${String(Date.now()).slice(-5)}`;

    before({ timeout: 20000 }, async () => {
        shop = await createTestTenant({ name: `Station codes ${Date.now()}` });
        other = await createTestTenant({ name: `Station codes other ${Date.now()}` });
        await ownerQuery('kitchen_stations').insert({ tenant_id: other.tenantId, name: 'Theirs', station_code: taken, pin_hash: bcrypt.hashSync('4321', 4) });
    });

    after({ timeout: 20000 }, async () => {
        await shop.cleanup();
        await other.cleanup();
    });

    // Returns the given codes in order
    const codes = (...list) => () => list.shift();

    it('retries with a new code after a clash, and the transaction carries on', async () => {
        const fresh = `F${String(Date.now()).slice(-5)}`;

        const result = await withTenant(shop.tenantId, async (trx) => {
            const station = await svc.createStation({ tenantId: shop.tenantId, name: 'Pass', pin: '1234', trx, generateCode: codes(taken, fresh) });
            // Still usable after the clash: a later statement in the same transaction works
            const count = await trx('kitchen_stations').count('* as n').first();
            return { station, count: Number(count.n) };
        });

        expect(result.station.station_code).to.equal(fresh);
        expect(result.count).to.equal(1);

        const saved = await ownerQuery('kitchen_stations').where({ station_code: fresh }).first('tenant_id');
        expect(saved.tenant_id).to.equal(shop.tenantId);
    });

    it('gives up with a clear error after five clashes', async () => {
        const attempt = withTenant(shop.tenantId, (trx) =>
            svc.createStation({ tenantId: shop.tenantId, name: 'Pass 2', pin: '1234', trx, generateCode: () => taken }));

        await expect(attempt).to.reject(Error, 'Could not generate a unique station code');
    });
});
