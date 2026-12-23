# strawberry-server

This is the shared backend for a multi-tenant pizza-ordering platform: one deployment serves
every tenant (each an independent pizza business with its own products, menus, service windows,
and admin accounts), isolated from each other by Postgres Row-Level Security — see
"Multi-tenancy" below for the full model and how to onboard a new tenant. Each tenant runs its
own separate storefront deployment (this organization's own is `selloutPizza`); there is no
shared multi-tenant storefront.

## Local development

Use a tool like `mkcert` to generate a trusted local SSL cert. It's free, one-time setup, and makes your dev environment match production.

Steps on macOS (since you're using /etc/hosts):

Install mkcert:
```
brew install mkcert
brew install nss  # For Firefox support, optional
```

Create your local CA (run once):
```
mkcert -install
```

Generate certs for your domain:
```
mkcert strawberry.local localhost 127.0.0.1
```

This creates strawberry.local+2.pem and strawberry.local+2-key.pem.

### For the UI
Update `vite.config.js`
```
export default {
  server: {
    host: 'strawberry.local',
    https: {
      key: fs.readFileSync(path.resolve('./strawberry.local+2-key.pem')),
      cert: fs.readFileSync(path.resolve('./strawberry.local+2.pem')),
    },
    port: 5173,
  },
};
```

### For your Hapi.js API server (assuming it's on a different port, e.g., 3000):
Use Hapi's hapi-ssl or built-in TLS:
```
const fs = require('fs');
const Hapi = require('@hapi/hapi');

const server = Hapi.server({
  host: 'strawberry.local',
  port: 3000,
  tls: {
    key: fs.readFileSync('./strawberry.local+2-key.pem'),
    cert: fs.readFileSync('./strawberry.local+2.pem'),
  },
});
```

### API server TLS behavior (server/index.js)

The API server now only loads the local TLS certificate when running in development. `server/index.js` will attach the `tls` option only when `process.env.NODE_ENV === 'development'`.

- To run the server with local TLS (development), place your generated cert files (`strawberry.local+2.pem` and `strawberry.local+2-key.pem`) in the project root (one level above the `server/` directory) so the server can read them via `path.resolve('../strawberry.local+2.pem')`.
- Start in development mode (TLS enabled), make sure the .env file is updated with:
```bash
NODE_ENV=development
```
- Start in production mode (TLS disabled — use your platform or reverse proxy for TLS), add this to .env
```bash
NODE_ENV=production
```

This keeps local development convenient (with mkcert-generated certs) while ensuring production deployments rely on proper platform-managed TLS.

## Checkout (Stripe)

`POST /api/v1/cart/checkout` (store API key + `X-Cart-Token`) creates a Stripe **Embedded**
Checkout Session from the cart's current product prices and returns `{ client_secret }` — the
storefront mounts Stripe's payment form inline on `/cart` with it, rather than redirecting to a
Stripe-hosted page. Calling it again for the same cart's in-progress session hands back the same
session, not a new one. The cart is closed, and its tax, billing details and Stripe ids are set,
only by the signed webhook `POST /api/v1/stripe/webhook` — identical regardless of hosted vs.
embedded, since both are the same Checkout Session object under the hood.

Note: `ui_mode: 'embedded'` is what this account's current pinned Stripe API version accepts —
newer accounts/versions may expect `'embedded_page'` instead (confirmed by testing live against
this account; Stripe's own docs describe the newer value). If Stripe starts rejecting
`createEmbeddedCheckoutSession()` with an "Invalid ui_mode" error, check which value the
account's pinned API version actually wants.

Environment variables:
```bash
STOREFRONT_URL=http://localhost:5173   # where Stripe redirects after payment
STRIPE_WEBHOOK_SECRET=whsec_...        # signing secret of the webhook endpoint
STRIPE_AUTOMATIC_TAX=true              # optional; requires Stripe Tax to be set up
```

Register `https://<api host>/api/v1/stripe/webhook` in the Stripe dashboard for `checkout.session.completed`. Only cards are accepted, so a completed session is always paid.

For local development, Stripe has no way to reach `localhost` directly, so webhooks never arrive (and carts never close) unless something forwards them — run `npm run stripe:listen` (wraps `stripe listen --events checkout.session.completed --forward-to https://localhost:10000/api/v1/stripe/webhook`) in its own terminal alongside `npm run dev`, and make sure `STRIPE_WEBHOOK_SECRET` matches the signing secret it prints. It's a separate manual step on purpose, not part of `npm run dev` itself — bundling it in would make the plain dev server fail/hang for anyone without the Stripe CLI installed and authenticated.

The forward-to URL must be `https://`, not `http://`: this server runs TLS locally (mkcert certs, see above), so a plain HTTP POST to port 10000 gets back a TLS alert instead of an HTTP response, and `stripe listen` logs that as a generic "malformed HTTP response" connection error with no further detail.

The `--events checkout.session.completed` flag matters, not just which event type: newer Stripe CLI versions require explicitly choosing an event format (`--events`, `--all-snapshot`, or `--all-thin`), and `completeCartFromSession()` reads `event.data.object` expecting the full, classic "snapshot" payload — naming the event directly via `--events` forwards it in that format, unlike `--all-thin`, which sends a lightweight payload this handler doesn't understand.

Installing the Stripe CLI (macOS, one-time setup):
```bash
brew install stripe/stripe-cli/stripe
stripe login   # opens a browser to link the CLI to your Stripe account (test mode)
```
For other platforms, see [Stripe's CLI install docs](https://docs.stripe.com/stripe-cli).

## Cart

- `GET /api/v1/cart` returns the cart with current product titles and prices, `customer_note`, and `checkout_in_progress` (read from the live Stripe session).
- `PUT /api/v1/cart/customer_note` saves the customer's note (max 500 characters).
- While a Stripe session is open the cart is locked: item edits and note changes get a 409 with `code: 'checkout_in_progress'`. Calling `POST /cart/checkout` again reuses the open session and returns its URL; cancelling releases the lock.
- `POST /cart/checkout` refusals are 409 with `data.code` of `item_unavailable` (with `product_id` and `title`), `over_limit`, `sold_out` or `no_open_service`.
- Checkout creation is serialised per cart in-process only; a multi-instance deployment needs a database lock.
- Live checks: `node --require dotenv/config scripts/checkCart.js` (needs a running server and Stripe test keys).

## Services (shop open windows)

Store callers (Basic auth with the store API key) read the next service; admins manage services through `/service` and `/services`.

| Route | Purpose |
|-------|---------|
| `GET /api/v1/services/next` | Current or next service: `status` (`open`, `sold_out`, `upcoming`, `none`), `server_now`, `remaining`, the published menu, and `next_service` when sold out |
| `GET /api/v1/services/next/stream` | Server-Sent Events. Sends the full state as an `update` event on connect and whenever it changes |

- All timestamps are UTC ISO-8601; the UIs display them in each tenant's own configured timezone (`tenants.timezone`, default America/Los_Angeles — see "Multi-tenancy" below).
- `remaining` is `inventory_count` minus pizzas on paid carts minus pizzas held by live checkouts. Only products whose product type slug is `pizza` count.
- A checkout holds its pizzas until the Stripe session expires plus 60 seconds (`carts.checkout_expires_at`). Cancel, expiry and payment all release or finalize the hold.
- `max_per_order` (minimum 1) caps pizzas per cart: `min(max_per_order, remaining)`. Products of any other type are not capped.
- Each menu product carries `limited: true` when it counts toward `remaining` and `max_per_order` (i.e. it is a pizza), so the storefront only caps those.
- A product on the menu can be marked out of stock for one service (`PUT /service/availability`, table `service_unavailable_products`). It stays on the menu with `available: false`, and both add-to-cart and checkout refuse it (`409 item_unavailable`), as they do any product not on the service's published menu. The next service starts with everything in stock.
- Pizza is a built-in product type (`server/plugins/productTypes/builtInProductTypes.js`): every tenant gets it at onboarding, it cannot be deleted or have its slug changed, and every product must have a product type.
- Carts whose service has ended and that have no live hold are emptied on next access; the response includes `cart_reset: "service_ended"` once.

### Stream behavior and operations

- State is re-evaluated every 3 seconds and also pushed immediately on checkout cancel and completion. A `: ping` comment is sent every 25 seconds.
- `SERVICE_STREAMS_PER_IP` (default `50`) limits concurrent streams per client IP; extra connections get `429`.
- The per-IP stream cap and the API rate limiter both key on the client IP. Behind a proxy, set `TRUSTED_PROXY_HOPS` to the number of proxies in front of the app (default `0` = use the connection address). The Nth entry from the right of `X-Forwarded-For` is used, so spoofed left-hand entries are ignored. Without it every shopper shares the proxy's IP and budget.
- Proxies must not buffer or compress the stream. The route sends `X-Accel-Buffering: no`, `Cache-Control: no-cache` and `Content-Encoding: identity`; for nginx also set `proxy_buffering off` and a long `proxy_read_timeout`.
- The stream hub is in-process. Running more than one server instance needs Postgres `LISTEN/NOTIFY` (or similar) so instances share change events.
- `node --require dotenv/config scripts/checkServiceState.js` checks the state boundaries against the dev DB using temporary rows.

## Service menus

A service uses one menu, which is an ordered list of products.

- `GET /service_menus` and `GET /service_menu?id=` accept the store key but only return published menus. Drafts are admin only.
- `GET /service_menu/products?id=` lists a menu's products in display order. Store callers only get published products.
- `PUT /service_menu/products?id=` (admin) replaces a menu's products and order with `{ "product_ids": [...] }`. The array order is the display order.
- `GET /service_menu/usage?id=` (admin) lists open or upcoming services that use the menu. The list endpoint also returns `product_count` and `services` for each menu.
- Deleting a menu is never blocked. Services that used it show no menu.
- Checkout refuses a cart item that is not on the service's current published menu.
- Order is stored in `service_menu_products.ordinal`. Products without one sort last, by title.

Verify with `node --require dotenv/config scripts/checkMenus.js` against a throwaway server on port 10077 (`CORS_ORIGINS` and `SESSION_COOKIE_SECURE=false` are not needed for the script).

## Product pictures (selloutPizza/specs/006-product-images)

Owners upload a picture per product from the admin. The server turns it into a 1200×900 card
(at most 300 KB) and a 160×160 thumb, both WebP, and stores them in Supabase Storage.

- `PUT /product/image?id=` (admin) takes `multipart/form-data` with one `file` field: JPEG, PNG or
  WebP, 10 MB or less. Errors carry `data.code`: `image_missing` (400), `image_too_large` (413),
  `image_unsupported_type` (415). A Storage outage is a 502 and leaves the product unchanged.
- `DELETE /product/image?id=` (admin) removes the picture. Removing twice is fine.
- Replacing or removing a picture, or deleting the product, deletes the old files after the
  response.
- The menu (`GET /services/next`) returns `image` and `image_alt`. Cart lines return `image_thumb`
  and `image_alt`.

Setup, once per environment, before deploying a server that has these routes:

1. Set `SUPABASE_SERVICE_ROLE_KEY` (Supabase → Project Settings → API → `service_role`). It's
   server only: never put it in the admin's or storefront's env.
2. Create the public bucket: `npm run ensure:image-bucket` (safe to run again).

Without the key the rest of the server works, and picture uploads fail with 502.

## "We're open" text alerts

Visitors can leave their mobile number on the storefront, or tap a button after ordering, to get a
text when the shop next opens. They're only added once they reply YES to a confirmation text, and
STOP takes them off. Sending is always a deliberate, staff-only action: creating or editing a
service window never texts anyone on its own. (This replaced the earlier email list, which was
dropped.)

| Route | Purpose |
|-------|---------|
| `POST /api/v1/subscribers` | Store key. Signs a phone up as pending and texts the confirmation. Same answer whatever the number's state, so it can't be used to probe who's subscribed. |
| `POST /api/v1/subscribers/from-order` | Store key. The same, with the phone from a paid order (by Checkout Session id). |
| `POST /api/v1/sms/inbound` | Twilio's webhook for replies (YES, STOP, START), checked against `X-Twilio-Signature`. |
| `POST /api/v1/sms/status` | Twilio's delivery reports (StatusCallback, requested on every text). Error 21610 opts that phone's confirmed signups out. |
| `GET /api/v1/subscribers` / `GET /api/v1/subscribers/count` | Admin. Lists subscribers / counts confirmed ones. |
| `DELETE /api/v1/subscriber?id=` | Admin. Opts the number out (not a hard delete). |
| `POST /api/v1/services/notify?id=` | Admin. "Notify subscribers": texts every confirmed subscriber and pushes to every browser subscription, then records a `notification_sends` row. Refused (409 `quiet_hours`) outside 8am-8pm shop time when there are text subscribers. |

**Twilio setup**:

1. Set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_MESSAGING_SERVICE_SID` or `TWILIO_FROM_NUMBER`. Set `TWILIO_FROM_NUMBER` (E.164) even with the Messaging Service: the storefront shows it as the number to text START to.
2. On the Twilio number (or its Messaging Service), set "A message comes in" to `POST https://<server>/api/v1/sms/inbound`.
3. Set `TWILIO_INBOUND_URL` to exactly that URL. The signature is computed over it, and it can't be rebuilt reliably from behind Render's proxy. Delivery reports go to the same URL ending in `/status` instead of `/inbound`; it's passed with each text, so leave the Messaging Service's "Delivery status callback" empty.
4. This server replies to a YES that confirms a signup with the opt-in message registered for the A2P campaign:
   `Sellout Pizza: You're in! We'll text you when we open for orders. Msg & data rates may apply. Msg frequency varies. Reply HELP for help, STOP to opt out.`
   Twilio's Advanced Opt-Out answers STOP, HELP, START and UNSTOP. In the Messaging Service's Opt-Out Management, set the same message as the opt-in reply, and keep YES out of the opt-in keywords so a YES never gets two replies. (Twilio only sends its opt-in reply to a number that texted STOP before, so it can't answer a first YES.)

## Multi-tenancy (specs/004-multi-tenant-supabase)

This is a shared-schema, multi-tenant app: one Postgres database (Supabase), every tenant-scoped
table carries a `tenant_id`, and Row-Level Security enforces isolation at the database layer. Each
tenant is its own pizza business, with its own admin login, products, menus and storefront.

**There is no public signup.** Onboarding a new tenant is a staff-only action, done by running a
script against the server's own database connection — not a form anyone can submit.

### Connecting to Supabase from Render (or any IPv4-only host)

Supabase's **direct connection** host (`db.<project-ref>.supabase.co`) only publishes an IPv6
(AAAA) DNS record unless the project has Supabase's paid IPv4 add-on. Render has no outbound
IPv6, so connecting from Render with the direct host fails with
`getaddrinfo ENOTFOUND db.<project-ref>.supabase.co` — the hostname is correct, there's just no
route to it from Render.

**Fix: use Supabase's Supavisor session pooler instead of the direct connection** — Dashboard →
Connect → "Session pooler" tab, not "Direct connection". It's IPv4-reachable and, unlike the
transaction-mode pooler on port 6543, preserves session state for the life of the connection,
which this app needs for `SET LOCAL` (RLS tenant-scoping, `server/db/knex.js`) and
`LISTEN/NOTIFY`.

```
SUPABASE_DB_HOST=aws-0-<region>.pooler.supabase.com
SUPABASE_DB_PORT=5432          # session mode — NOT 6543 (transaction mode)
SUPABASE_DB_USER=postgres.<project-ref>
```

**`SUPABASE_APP_DB_USER`/`SUPABASE_APP_DB_PASS` need the same `<role>.<project-ref>` format**,
since Supavisor multiplexes many projects over one host and reads that suffix to route the
connection:

```
SUPABASE_APP_DB_USER=<role-name>.<project-ref>   # e.g. strawberry_app.sahdfuamlwsdvhxrmmqe
```

The role itself is still created *without* the suffix —
`CREATE ROLE <role-name> LOGIN PASSWORD '...'` in the Supabase SQL editor — the suffix is only a
connection-routing convention, not part of the role name. Don't `CREATE ROLE` with the dotted
name; that creates an unrelated, unused role. Migrations that `GRANT`/`REVOKE` against this role
(`20251106123100_multi_tenant_foundation.js` and every migration that follows its `APP_ROLE` pattern) strip
the suffix back off before using it in SQL, since Postgres role names can't contain a dot.

### Onboarding a new tenant

```
SUPABASE_SERVICE_ROLE_KEY=<service_role secret, Project Settings → API> \
  npm run onboard-tenant -- "Tenant's Business Name" "America/New_York" owner@example.com
```

Make sure `ADMIN_URL` in `.env` is set to wherever `strawberry-admin` is actually reachable
(locally, that's `https://strawberry.local:5173` per the mkcert setup above, not
`http://localhost:5173`) before running this — it's where the invite email's link sends the new
owner to set their password, and it's baked into that email at send time, so an unset/wrong value
can't be fixed after the fact without re-inviting.

This does four things in one go:
1. Creates the tenant's row in `tenants` (name + IANA timezone — displayed in that zone in the
   admin and storefront UIs; everything is stored in UTC).
2. Invites the owner's email via Supabase Auth (`auth.admin.inviteUserByEmail`) — they get an
   email with a link to set their own password and land on `strawberry-admin`'s login page. No
   password is ever chosen or seen by staff.
3. Creates the matching `admin_users` row (`role: 'owner'`), which is what every RLS policy and
   the `/admin/me` authorization check actually read — the Supabase Auth user alone grants no
   access to anything until this row exists.
4. Issues one storefront API key and prints it once (it's bcrypt-hashed before being stored, so
   this is the only time it's recoverable).

**Hand the printed API key to the new tenant's own developer.** `selloutPizza` in this
organization's repos is only the platform owner's own storefront — every other tenant builds and
deploys their *own* separate storefront project, configured with their own `VITE_API_KEY`
pointing at this same server. There's no shared multi-tenant storefront to add them to.

The `SUPABASE_SERVICE_ROLE_KEY` bypasses RLS and every Auth check, so it's passed as a one-off
env var for this single command, not stored in `.env` — same reasoning as the DB superuser
password already not living in `.env` for the production project.

Run `npm run test:onboarding` to verify the script's DB-side logic (two tenants, sharing nothing)
without needing a real service-role key or sending a real email — it stubs the Supabase Auth call
and checks the real database writes.
