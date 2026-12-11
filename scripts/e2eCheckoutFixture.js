// A throwaway tenant with an open service, for the storefront's real Stripe checkout e2e test
// (selloutPizza/e2e/stripeCheckout.spec.ts, spec 004 T024). Runs as the owner, like the test
// fixtures it reuses, and never touches any other tenant's data.
//
//   node --require dotenv/config scripts/e2eCheckoutFixture.js setup
//     → prints JSON { tenantId, apiKey, pizzaTitle } on its last line
//   node --require dotenv/config scripts/e2eCheckoutFixture.js teardown <tenantId>
//
// dotenv is loaded with --require, not here: ESM imports are hoisted above dotenv.config(), so
// knexfile.js would read process.env.DB_* too early (see makeApiKey.js).
import { addProductType, closeOwnerDb, createTestTenant, deleteTestTenant, ownerQuery } from '../server/utils/testHelpers.js';

// Teardown refuses any tenant without this name, so a mistyped id can't delete a real shop
const NAME_PREFIX = 'E2E checkout';
const PIZZA_TITLE = 'E2E Margherita';
const HOUR = 60 * 60 * 1000;

async function setup() {
    const tenant = await createTestTenant({
        name: `${NAME_PREFIX} ${new Date().toISOString()}`,
        withApiKey: true,
        product: { title: PIZZA_TITLE, base_price: 1500 },
    });

    const [drink] = await ownerQuery('products').insert({
        tenant_id: tenant.tenantId,
        title: 'E2E Lemonade',
        published: true,
        base_price: 300,
        product_type: await addProductType(tenant.tenantId),
    }).returning('*');

    const [menu] = await ownerQuery('service_menus')
        .insert({ tenant_id: tenant.tenantId, title: 'E2E menu', published: true })
        .returning('*');

    await ownerQuery('service_menu_products').insert([
        { tenant_id: tenant.tenantId, service_menu_id: menu.id, product_id: tenant.product.id, ordinal: 1 },
        { tenant_id: tenant.tenantId, service_menu_id: menu.id, product_id: drink.id, ordinal: 2 },
    ]);

    await ownerQuery('service').insert({
        tenant_id: tenant.tenantId,
        start_at: new Date(Date.now() - HOUR),
        end_at: new Date(Date.now() + HOUR),
        inventory_count: 10,
        max_per_order: 4,
        service_menu_id: menu.id,
    });

    console.log(JSON.stringify({ tenantId: tenant.tenantId, apiKey: tenant.apiKey, pizzaTitle: PIZZA_TITLE }));
}

async function teardown(tenantId) {
    const tenant = tenantId && await ownerQuery('tenants').where({ id: tenantId }).first('name');

    if (!tenant) {
        console.log(`No tenant ${tenantId}; nothing to tear down`);
        return;
    }

    if (!tenant.name.startsWith(NAME_PREFIX)) {
        throw new Error(`Refusing to delete tenant ${tenantId} ("${tenant.name}"): not an e2e fixture`);
    }

    await deleteTestTenant(tenantId);
    console.log(`Deleted e2e tenant ${tenantId}`);
}

const [command, tenantId] = process.argv.slice(2);

try {
    if (command === 'setup') {
        await setup();
    }
    else if (command === 'teardown') {
        await teardown(tenantId);
    }
    else {
        console.error('Usage: e2eCheckoutFixture.js setup | teardown <tenantId>');
        process.exitCode = 1;
    }
}
catch (err) {
    console.error(err);
    process.exitCode = 1;
}
finally {
    await closeOwnerDb();
}
