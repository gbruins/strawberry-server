// Dev-only demo shop for the admin dashboard (selloutPizza/specs/007-admin-dashboard, FR-024/025,
// research R12). Builds "Demo Pizza (dashboard)" with a few months of realistic history: service
// nights that sell out and nights that don't, pizzas and sides, regulars and one-time customers,
// abandoned carts and abandoned checkouts, and an order rush after opening.
//
//   npm run seed:dashboard-demo                              # create/regenerate the demo data
//   npm run seed:dashboard-demo -- --owner-email you+demo@…  # also invite an owner to sign in
//   options: --months 3  --seed 42
//
// An admin login belongs to exactly one shop, so the demo shop needs its own owner: pass an
// address you control (a "+demo" alias works). The invite is sent once; later runs only
// regenerate data. Re-running replaces this shop's products, menus, services and carts and
// nothing else: any other tenant is refused, and production is refused outright.
//
// dotenv is loaded with --require (see package.json): ESM imports are hoisted above any
// dotenv.config() call, so knexfile.js would read process.env.DB_* too early.
import bcrypt from 'bcryptjs';
import { randomUUID as uuidv4 } from 'node:crypto';
import { fromZonedTime, formatInTimeZone } from 'date-fns-tz';
import { createClient } from '@supabase/supabase-js';
import { ownerQuery, closeOwnerDb } from '../server/utils/testHelpers.js';
import { sha256Hex } from '../server/utils/utils.js';
import { BUILT_IN_SLUGS, ensureBuiltInProductTypes, nextTypeValue, PIZZA_SLUG } from '../server/plugins/productTypes/builtInProductTypes.js';

export const DEMO_TENANT_NAME = 'Demo Pizza (dashboard)';
const TIMEZONE = 'America/Los_Angeles';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const PIZZAS = [
    { title: 'Margherita', base_price: 1800, weight: 5 },
    { title: 'Pepperoni', base_price: 2000, weight: 6 },
    { title: 'Mushroom & Thyme', base_price: 1900, weight: 3 },
    { title: 'Sausage & Peppers', base_price: 2200, weight: 3 },
    { title: 'Garden Veggie', base_price: 2000, weight: 2 }
];

const SIDES = [
    { title: 'Garlic Knots', base_price: 600, weight: 4 },
    { title: 'Caesar Salad', base_price: 900, weight: 2 },
    { title: 'Lemonade', base_price: 350, weight: 3 }
];

function parseArgs(argv) {
    const args = { months: 3, seed: 42, ownerEmail: null };

    for(let i = 0; i < argv.length; i++) {
        const [flag, value] = [argv[i], argv[i + 1]];

        if(flag === '--owner-email') { args.ownerEmail = value; i++; }
        else if(flag === '--months') { args.months = Number(value); i++; }
        else if(flag === '--seed') { args.seed = Number(value); i++; }
        else { throw new Error(`Unknown option ${flag}`); }
    }

    if(!(args.months > 0 && args.months <= 24)) {
        throw new Error('--months must be between 1 and 24');
    }

    return args;
}

// mulberry32: small, fast, and the same numbers for the same seed, so the demo is reproducible
function makeRandom(seed) {
    let a = seed >>> 0;

    const next = () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    return {
        next,
        int: (min, max) => min + Math.floor(next() * (max - min + 1)),
        chance: (p) => next() < p,
        pick: (items) => {
            const total = items.reduce((sum, item) => sum + (item.weight ?? 1), 0);
            let roll = next() * total;

            for(const item of items) {
                roll -= item.weight ?? 1;
                if(roll < 0) return item;
            }

            return items[items.length - 1];
        }
    };
}

const localDate = (instant) => formatInTimeZone(instant, TIMEZONE, 'yyyy-MM-dd');
const localAt = (ymd, hhmm) => fromZonedTime(`${ymd}T${hhmm}:00`, TIMEZONE);

function addDays(ymd, days) {
    const [y, m, d] = ymd.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

const weekday = (ymd) => new Date(`${ymd}T12:00:00Z`).getUTCDay();


/**
 * Finds the demo shop or creates it, then makes sure it has what a real shop has (the built-in
 * product types and a storefront key), so a run that failed halfway is repaired by the next one.
 */
async function findOrCreateDemoTenant() {
    const existing = await ownerQuery('tenants').where({ name: DEMO_TENANT_NAME }).first();
    const tenant = existing ?? (await ownerQuery('tenants').insert({ name: DEMO_TENANT_NAME, timezone: TIMEZONE }).returning('*'))[0];

    await ensureBuiltInProductTypes(ownerQuery, tenant.id);

    let apiKey = null;

    // A storefront key, so the demo shop can also be opened in the storefront
    if(!(await ownerQuery('tenant_api_keys').where({ tenant_id: tenant.id }).first('tenant_id'))) {
        apiKey = uuidv4().replace(/-/g, '');
        await ownerQuery('tenant_api_keys').insert({
            tenant_id: tenant.id,
            key_hash: bcrypt.hashSync(apiKey, bcrypt.genSaltSync(10)),
            lookup_hash: sha256Hex(apiKey)
        });
    }

    return { tenant, created: !existing, apiKey };
}


/** Invites `email` as the demo shop's owner, the same way scripts/onboardTenant.js does. */
async function inviteOwner(tenantId, email) {
    const already = await ownerQuery('admin_users').where({ tenant_id: tenantId }).first('id');

    if(already) {
        console.log('  The demo shop already has an owner; no invite sent.');
        return;
    }

    if(!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
        throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are needed to invite the owner');
    }

    const supabaseAdmin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
    const adminUrl = process.env.ADMIN_URL || 'http://localhost:5173';
    const { data, error } = await supabaseAdmin.auth.admin.inviteUserByEmail(email, { redirectTo: `${adminUrl}/reset-password` });

    if(error) {
        throw new Error(`Supabase invite failed for ${email}: ${error.message}`);
    }

    await ownerQuery('admin_users').insert({ id: data.user.id, tenant_id: tenantId, role: 'owner', is_platform_staff: false });
    console.log(`  Invited ${email} as the demo shop's owner. Accept the email to set a password.`);
}


/** Removes everything the previous run generated. The tenant, its owner and its API key stay. */
async function clearDemoData(tenantId) {
    const builtInTypes = await ownerQuery('product_types').where({ tenant_id: tenantId }).whereIn('slug', BUILT_IN_SLUGS).pluck('value');

    await ownerQuery('cart_items').where({ tenant_id: tenantId }).del();
    await ownerQuery('carts').where({ tenant_id: tenantId }).del();
    await ownerQuery('service_unavailable_products').where({ tenant_id: tenantId }).del();
    await ownerQuery('service').where({ tenant_id: tenantId }).del();
    await ownerQuery('service_menu_products').where({ tenant_id: tenantId }).del();
    await ownerQuery('service_menus').where({ tenant_id: tenantId }).del();
    await ownerQuery('products').where({ tenant_id: tenantId }).del();
    await ownerQuery('product_types').where({ tenant_id: tenantId }).whereNotIn('value', builtInTypes).del();
    await ownerQuery('tenant_pickup_counters').where({ tenant_id: tenantId }).del();
}


async function createCatalog(tenantId) {
    const pizzaType = (await ownerQuery('product_types').where({ tenant_id: tenantId, slug: PIZZA_SLUG }).first('value')).value;
    const typeValues = await ownerQuery('product_types').where({ tenant_id: tenantId }).pluck('value');
    const sidesType = nextTypeValue(typeValues);
    await ownerQuery('product_types').insert({ tenant_id: tenantId, name: 'Sides & drinks', slug: 'sides', value: sidesType, published: true });

    const insert = async (items, productType) => {
        const rows = await ownerQuery('products')
            .insert(items.map(({ title, base_price }) => ({ tenant_id: tenantId, title, base_price, published: true, product_type: productType })))
            .returning('*');
        return rows.map((row, i) => ({ ...row, weight: items[i].weight }));
    };

    const pizzas = await insert(PIZZAS, pizzaType);
    const sides = await insert(SIDES, sidesType);

    const [menu] = await ownerQuery('service_menus').insert({ tenant_id: tenantId, title: 'Demo menu', published: true }).returning('*');
    await ownerQuery('service_menu_products').insert(
        [...pizzas, ...sides].map((product, i) => ({ tenant_id: tenantId, service_menu_id: menu.id, product_id: product.id, ordinal: i + 1 }))
    );

    return { pizzas, sides, menuId: menu.id };
}


/** The service nights: about 2.5 a week on Wed–Sun evenings, plus one open now and one later today. */
function planServices(rand, months, now) {
    const today = localDate(now);
    const first = addDays(today, -Math.round(months * 30.4));
    const nights = [];

    for(let day = first; day < today; day = addDays(day, 1)) {
        const dow = weekday(day);
        // Wed, Thu, Fri, Sat, Sun with Friday/Saturday the likeliest
        const odds = { 3: 0.35, 4: 0.45, 5: 0.85, 6: 0.85, 0: 0.2 }[dow] ?? 0;

        if(rand.chance(odds)) {
            const start = localAt(day, rand.chance(0.7) ? '17:00' : '17:30');
            nights.push({ start, end: new Date(start.getTime() + 3 * HOUR), inventory: 30 + 5 * rand.int(0, 6), sellsOut: rand.chance(0.6), kind: 'ended' });
        }
    }

    const liveStart = new Date(now.getTime() - 40 * MIN);
    nights.push({ start: liveStart, end: new Date(liveStart.getTime() + 3 * HOUR), inventory: 40, sellsOut: false, kind: 'in_progress' });

    const laterStart = new Date(now.getTime() + 4 * HOUR);
    nights.push({ start: laterStart, end: new Date(laterStart.getTime() + 3 * HOUR), inventory: 40, sellsOut: false, kind: 'upcoming' });

    return nights;
}


// Customers: a weighted pool, so a few regulars order often and most people order once or twice.
// The pool grows with the history (about 80 people a month) so a long range isn't all regulars.
function makeCustomers(rand, months) {
    const size = Math.max(120, Math.round(80 * months));
    const pool = Array.from({ length: size }, (_, i) => ({ email: `guest${String(i + 1).padStart(4, '0')}@example.com`, weight: 1 / Math.pow(i + 1, 0.9) }));

    return () => {
        const { email } = rand.pick(pool);
        // Some checkouts type their email differently; the dashboard must still match them
        if(rand.chance(0.08)) return ` ${email[0].toUpperCase()}${email.slice(1)} `;
        return email;
    };
}


function pizzasPerOrder(rand) {
    return rand.pick([{ n: 1, weight: 30 }, { n: 2, weight: 40 }, { n: 3, weight: 20 }, { n: 4, weight: 10 }]).n;
}


async function generateNight(night, ctx) {
    const { rand, tenantId, catalog, nextEmail, now } = ctx;
    const [service] = await ownerQuery('service').insert({
        tenant_id: tenantId,
        start_at: night.start,
        end_at: night.end,
        inventory_count: night.inventory,
        max_per_order: 4,
        service_menu_id: catalog.menuId
    }).returning('*');

    if(night.kind === 'upcoming') {
        return { orders: 0, revenue: 0 };
    }

    const target = night.sellsOut ? night.inventory : Math.round(night.inventory * (0.5 + rand.next() * 0.42));
    // Sell-out nights go fast; the rest trickle in across the evening
    const meanMinutes = night.sellsOut ? 9 + rand.next() * 10 : 40;
    const latest = night.kind === 'in_progress' ? (now - night.start) / MIN - 1 : 175;

    const orders = [];
    let sold = 0;

    while(sold < target) {
        const pizzas = Math.min(pizzasPerOrder(rand), target - sold);
        const minutes = Math.min(latest, -Math.log(1 - rand.next()) * meanMinutes);
        orders.push({ pizzas, minutes });
        sold += pizzas;

        // An in-progress night stops at "now"
        if(night.kind === 'in_progress' && orders.length >= 14) break;
    }

    orders.sort((a, b) => a.minutes - b.minutes);

    const day = localDate(night.start);
    let code = 100;
    let revenue = 0;

    const cartsToInsert = [];
    const itemsByCart = [];

    for(const order of orders) {
        const paidAt = new Date(night.start.getTime() + order.minutes * MIN + rand.int(0, 59) * 1000);
        const items = [];

        for(let i = 0; i < order.pizzas; i++) {
            const pizza = rand.pick(catalog.pizzas);
            const line = items.find((it) => it.product.id === pizza.id);
            if(line) line.qty++; else items.push({ product: pizza, qty: 1 });
        }

        if(rand.chance(0.4)) {
            items.push({ product: rand.pick(catalog.sides), qty: rand.int(1, 2) });
        }

        const subtotal = items.reduce((sum, it) => sum + it.qty * it.product.base_price, 0);
        revenue += subtotal;

        cartsToInsert.push({
            tenant_id: tenantId,
            service_id: service.id,
            created_at: new Date(paidAt.getTime() - rand.int(3, 12) * MIN),
            checkout_started_at: new Date(paidAt.getTime() - rand.int(1, 3) * MIN),
            closed_at: paidAt,
            billing_email: rand.chance(0.97) ? nextEmail() : null,
            sales_tax: Math.round(subtotal * 0.09),
            pickup_code: code++,
            pickup_code_date: day
        });
        itemsByCart.push(items);
    }

    // Carts that never paid: browsed and left (about 20%), or opened checkout and left (about 10%)
    const abandoned = Math.round(orders.length * 0.3);

    for(let i = 0; i < abandoned; i++) {
        const createdAt = new Date(night.start.getTime() + Math.min(latest, rand.next() * 90) * MIN);
        const startedCheckout = i % 3 === 0;

        cartsToInsert.push({
            tenant_id: tenantId,
            service_id: service.id,
            created_at: createdAt,
            checkout_started_at: startedCheckout ? new Date(createdAt.getTime() + rand.int(2, 6) * MIN) : null,
            closed_at: null
        });
        itemsByCart.push([{ product: rand.pick(catalog.pizzas), qty: rand.int(1, 2) }]);
    }

    const carts = await ownerQuery('carts').insert(cartsToInsert).returning('id');
    const items = carts.flatMap((cart, i) => itemsByCart[i].map((it) => ({
        tenant_id: tenantId,
        cart_id: cart.id,
        qty: it.qty,
        created_at: cartsToInsert[i].created_at,
        product: { id: it.product.id, title: it.product.title, base_price: it.product.base_price }
    })));
    await ownerQuery('cart_items').insert(items);

    // Real orders placed today must not reuse a seeded pickup code
    if(day === localDate(now) && code > 100) {
        await ownerQuery('tenant_pickup_counters')
            .insert({ tenant_id: tenantId, counter_date: day, last_code: code - 1 })
            .onConflict(['tenant_id', 'counter_date']).merge();
    }

    return { orders: orders.length, revenue };
}


async function main() {
    if(process.env.NODE_ENV === 'production') {
        throw new Error('seed:dashboard-demo is for development databases only');
    }

    const args = parseArgs(process.argv.slice(2));
    const rand = makeRandom(args.seed);
    const now = new Date();

    const { tenant, created, apiKey } = await findOrCreateDemoTenant();

    if(tenant.name !== DEMO_TENANT_NAME) {
        throw new Error(`Refusing to touch tenant "${tenant.name}"`);
    }

    console.log(`${created ? 'Created' : 'Regenerating'} "${DEMO_TENANT_NAME}" (${tenant.id})`);

    if(apiKey) {
        console.log(`  Storefront API key (shown once): ${apiKey}`);
    }

    await clearDemoData(tenant.id);
    const catalog = await createCatalog(tenant.id);
    const nights = planServices(rand, args.months, now);
    const ctx = { rand, tenantId: tenant.id, catalog, nextEmail: makeCustomers(rand, args.months), now };

    let orders = 0;
    let revenue = 0;

    for(const night of nights) {
        const result = await generateNight(night, ctx);
        orders += result.orders;
        revenue += result.revenue;
    }

    // Recording "began" before the history, so the demo funnel covers every generated cart
    await ownerQuery('tenants').where({ id: tenant.id }).update({ checkout_tracking_since: new Date(nights[0].start.getTime() - 24 * HOUR) });

    if(args.ownerEmail) {
        await inviteOwner(tenant.id, args.ownerEmail);
    }
    else if(!(await ownerQuery('admin_users').where({ tenant_id: tenant.id }).first('id'))) {
        console.log('  No owner yet: re-run with --owner-email <address> to be able to sign in.');
    }

    console.log(`  ${nights.length} services, ${orders} paid orders, $${(revenue / 100).toFixed(2)} pre-tax revenue`);
}

try {
    await main();
}
catch(err) {
    console.error(err.message || err);
    process.exitCode = 1;
}
finally {
    await closeOwnerDb();
}
