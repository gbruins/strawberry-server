import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import { init } from '../../../index.js';
import { createTestTenant } from '../../../utils/testHelpers.js';

export const lab = Lab.script();
const { describe, it, before, after } = lab;

// Kitchen station login and session use (Kitchen Display System). Both resolve the station
// before any tenant is known, through the lookup functions in
// 20261211140000_lookup_tables_definer_functions.js.
describe('Kitchen station login and sessions', () => {
    let server;
    let shop;
    let other;
    let station;

    const adminAuth = (tenantId) => ({ strategy: 'adminBearer', credentials: { tenant_id: tenantId, role: 'owner', is_platform_staff: false } });
    const bearer = (token) => ({ Authorization: `Bearer ${token}` });
    const login = (stationCode, pin) => server.inject({ method: 'POST', url: '/api/v1/kitchen/session', payload: { station_code: stationCode, pin } });

    async function createStation(tenant, name, pin) {
        const res = await server.inject({ method: 'POST', url: '/api/v1/kitchen/stations', auth: adminAuth(tenant.tenantId), payload: { name, pin } });
        expect(res.statusCode).to.equal(200);
        return res.result.data;
    }

    before({ timeout: 20000 }, async () => {
        server = await init();
        shop = await createTestTenant({ name: `Kitchen auth ${Date.now()}` });
        other = await createTestTenant({ name: `Kitchen auth other ${Date.now()}` });
        station = await createStation(shop, 'Pass', '4321');
        await createStation(other, 'Other pass', '4321');
    });

    after({ timeout: 20000 }, async () => {
        await shop.cleanup();
        await other.cleanup();
    });

    it('logs a station in with its code and PIN, for its own shop', async () => {
        const res = await login(station.station_code, '4321');

        expect(res.statusCode).to.equal(200);
        expect(res.result.data).to.include({ tenant_id: shop.tenantId, station_name: 'Pass' });
        expect(res.result.data.station_session_token).to.be.a.string();
    });

    it('rejects a wrong PIN and an unknown code the same way', async () => {
        const wrongPin = await login(station.station_code, '9999');
        const unknown = await login('NOSUCHCODE', '4321');

        expect(wrongPin.statusCode).to.equal(401);
        expect(unknown.statusCode).to.equal(401);
        expect(unknown.result.message).to.equal(wrongPin.result.message);
    });

    it('accepts the session token on station routes, and rejects a made-up one', async () => {
        const token = (await login(station.station_code, '4321')).result.data.station_session_token;

        const ok = await server.inject({ method: 'POST', url: '/api/v1/kitchen/session/verify-pin', headers: bearer(token), payload: { pin: '4321' } });
        const tickets = await server.inject({ method: 'GET', url: '/api/v1/kitchen/tickets', headers: bearer(token) });
        const bogus = await server.inject({ method: 'GET', url: '/api/v1/kitchen/tickets', headers: bearer('not-a-real-token') });

        expect(ok.statusCode).to.equal(200);
        expect(ok.result.data.valid).to.be.true();
        expect(tickets.statusCode).to.equal(200);
        expect(bogus.statusCode).to.equal(401);
    });

    it('ends the session and blocks login once the station is revoked', async () => {
        const temp = await createStation(shop, 'Temp', '1111');
        const token = (await login(temp.station_code, '1111')).result.data.station_session_token;

        const revoke = await server.inject({ method: 'DELETE', url: `/api/v1/kitchen/stations?id=${temp.id}`, auth: adminAuth(shop.tenantId) });
        expect(revoke.statusCode).to.equal(200);

        const afterRevoke = await server.inject({ method: 'GET', url: '/api/v1/kitchen/tickets', headers: bearer(token) });
        expect(afterRevoke.statusCode).to.equal(401);
        expect((await login(temp.station_code, '1111')).statusCode).to.equal(401);
    });
});
