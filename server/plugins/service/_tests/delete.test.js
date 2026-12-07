import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import { init } from '../../../index.js';
import { createTestTenant, ownerQuery } from '../../../utils/testHelpers.js';

export const lab = Lab.script();
const { describe, it, before, after } = lab;

// carts.service_id / notification_sends.service_id have no ON DELETE rule — ServiceService.del
// must refuse services with orders and clean up everything else, never surface a raw FK error.
describe('Service delete', () => {
    let server;
    let tenant;
    let day = 1;

    function adminAuth(tenantId) {
        return { strategy: 'adminBearer', credentials: { tenant_id: tenantId, role: 'owner', is_platform_staff: false } };
    }

    async function createService() {
        // Distinct windows so the overlap check never trips.
        const d = String(day++).padStart(2, '0');
        const [row] = await ownerQuery('service')
            .insert({
                tenant_id: tenant.tenantId,
                start_at: `2026-03-${d}T17:00:00.000Z`,
                end_at: `2026-03-${d}T20:00:00.000Z`
            })
            .returning('id');
        return row.id;
    }

    async function addCart(serviceId, fields = {}) {
        const [row] = await ownerQuery('carts')
            .insert({ tenant_id: tenant.tenantId, service_id: serviceId, ...fields })
            .returning('id');
        return row.id;
    }

    function deleteService(id) {
        return server.inject({
            method: 'DELETE',
            url: `/api/v1/service?id=${id}`,
            auth: adminAuth(tenant.tenantId)
        });
    }

    before({ timeout: 20000 }, async () => {
        server = await init();
        tenant = await createTestTenant({ name: 'Service delete test tenant' });
    });

    after({ timeout: 10000 }, async () => {
        await ownerQuery('carts').where({ tenant_id: tenant.tenantId }).del();
        await ownerQuery('notification_sends').where({ tenant_id: tenant.tenantId }).del();
        await ownerQuery('service').where({ tenant_id: tenant.tenantId }).del();
        await tenant.cleanup();
        await server.stop();
    });

    it('deletes a service with abandoned carts and notification history', { timeout: 15000 }, async () => {
        const serviceId = await createService();
        const cartId = await addCart(serviceId, { checkout_expires_at: new Date(Date.now() - 60000) });
        await ownerQuery('notification_sends').insert({ tenant_id: tenant.tenantId, service_id: serviceId, recipient_count: 3 });

        const res = await deleteService(serviceId);

        expect(res.statusCode).to.equal(200);
        expect(await ownerQuery('service').where({ id: serviceId }).first()).to.not.exist();

        const cart = await ownerQuery('carts').where({ id: cartId }).first();
        expect(cart.service_id).to.be.null();
        expect(cart.checkout_expires_at).to.be.null();
        expect(await ownerQuery('notification_sends').where({ service_id: serviceId }).first()).to.not.exist();
    });

    it('refuses to delete a service with a paid order', { timeout: 15000 }, async () => {
        const serviceId = await createService();
        const cartId = await addCart(serviceId, { closed_at: new Date() });

        const res = await deleteService(serviceId);

        expect(res.statusCode).to.equal(409);
        expect(res.result.message).to.include('orders');
        expect(await ownerQuery('service').where({ id: serviceId }).first()).to.exist();
        expect((await ownerQuery('carts').where({ id: cartId }).first()).service_id).to.equal(serviceId);
    });

    it('refuses to delete a service with a live checkout hold', { timeout: 15000 }, async () => {
        const serviceId = await createService();
        await addCart(serviceId, { checkout_expires_at: new Date(Date.now() + 10 * 60000) });

        const res = await deleteService(serviceId);

        expect(res.statusCode).to.equal(409);
        expect(await ownerQuery('service').where({ id: serviceId }).first()).to.exist();
    });
});
