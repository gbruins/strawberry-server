import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import { init } from '../../../index.js';
import { createTestTenant, ownerQuery } from '../../../utils/testHelpers.js';
import { customerName } from '../KitchenTicketController.js';

export const lab = Lab.script();
const { describe, it, before, after } = lab;

const HOUR = 60 * 60 * 1000;

// GET /kitchen/tickets: what a kitchen card shows, and which completed tickets the board lists
describe('Kitchen tickets', () => {
    let server;
    let shop;
    let token;
    let current;
    let lastNight;

    const adminAuth = (tenantId) => ({ strategy: 'adminBearer', credentials: { tenant_id: tenantId, role: 'owner', is_platform_staff: false } });

    async function addService(startOffsetMs, durationMs) {
        const start = new Date(Date.now() + startOffsetMs);
        const [service] = await ownerQuery('service').insert({
            tenant_id: shop.tenantId,
            start_at: start,
            end_at: new Date(start.getTime() + durationMs),
            inventory_count: 20,
            max_per_order: 4
        }).returning('*');

        return service;
    }

    async function ticket(service, kitchenStatus, extra = {}) {
        const [cart] = await ownerQuery('carts').insert({
            tenant_id: shop.tenantId,
            service_id: service.id,
            closed_at: new Date(),
            kitchen_status: kitchenStatus,
            kitchen_status_updated_at: new Date(),
            ...extra
        }).returning('*');

        return cart;
    }

    const getTickets = () => server.inject({ method: 'GET', url: '/api/v1/kitchen/tickets', headers: { Authorization: `Bearer ${token}` } });

    before({ timeout: 20000 }, async () => {
        server = await init();
        shop = await createTestTenant({ name: `Kitchen tickets ${Date.now()}` });

        const station = await server.inject({ method: 'POST', url: '/api/v1/kitchen/stations', auth: adminAuth(shop.tenantId), payload: { name: 'Pass', pin: '4321' } });
        const login = await server.inject({ method: 'POST', url: '/api/v1/kitchen/session', payload: { station_code: station.result.data.station_code, pin: '4321' } });
        token = login.result.data.station_session_token;

        // Started an hour ago and still open, and one that ended a day ago
        current = await addService(-HOUR, 3 * HOUR);
        lastNight = await addService(-27 * HOUR, 3 * HOUR);
    });

    after({ timeout: 20000 }, async () => {
        await ownerQuery('carts').where({ tenant_id: shop.tenantId }).del();
        await ownerQuery('service').where({ tenant_id: shop.tenantId }).del();
        await shop.cleanup();
        await server.stop();
    });

    it('shows the customer name and phone, but no other billing details', async () => {
        const cart = await ticket(current, 'queued', {
            billing_firstName: 'Ada',
            billing_lastName: 'Lovelace',
            billing_phone: ' +15555550123 ',
            billing_email: 'ada@example.com',
            billing_streetAddress: '1 Main St'
        });

        const res = await getTickets();
        const found = res.result.data.find((t) => t.id === cart.id);

        expect(res.statusCode).to.equal(200);
        expect(found).to.include({ customer_name: 'Ada Lovelace', customer_phone: '+15555550123' });
        expect(found).to.not.include(['billing_email', 'billing_firstName', 'billing_lastName', 'billing_phone', 'billing_streetAddress']);
    });

    it('lists completed tickets only for the current service, but every unfinished one', async () => {
        const doneNow = await ticket(current, 'completed');
        const doneLastNight = await ticket(lastNight, 'completed');
        const stuckLastNight = await ticket(lastNight, 'in_progress');

        const ids = (await getTickets()).result.data.map((t) => t.id);

        expect(ids).to.include([doneNow.id, stuckLastNight.id]);
        expect(ids).to.not.include(doneLastNight.id);
    });

    it('joins first and last name, and gives null when both are blank', () => {
        expect(customerName('Ada', null)).to.equal('Ada');
        expect(customerName(' ', '')).to.be.null();
        expect(customerName(null, 'Lovelace')).to.equal('Lovelace');
    });
});
