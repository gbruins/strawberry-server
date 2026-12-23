# strawberry-server

Node/Hapi.js 21 API backend for a multi-tenant pizza ordering platform. Three repos total:
- `selloutPizza` — customer-facing Vue storefront SPA (authenticates via per-tenant API key, not Supabase)
- `strawberry-admin` — owner/admin Vue SPA (authenticates via Supabase Auth JWT)
- `strawberry-server` (this repo) — the API both of the above talk to; Knex query builder against Supabase-hosted Postgres, with Postgres RLS enforced via a restricted non-superuser DB role

## Data model essentials

- There is no "Order" entity — an order is a `carts` row (`server/db/migrations/20251106122000_carts.js`) that gets "closed" at checkout. Fulfillment-relevant columns: `closed_at` (payment confirmed, set in `CheckoutService.completeCartFromSession()`), `shipped_at` (defined, currently unused for fulfillment), `deleted_at`.
- `pickup_code`/`pickup_code_date` (migration `20251106123300_pickup_codes.js`) is the de facto order number shown to customers and used in emails.
- Order contents live in a separate `cart_items` table (`server/db/migrations/20251106122200_cart_items.js`), related to `carts` — not inline columns on `carts`. See `CheckoutService.js:456-460` for the standard `cart_items → {name, quantity, price}` mapping used when building email payloads.
- Product types are per tenant; products point at one by `products.product_type = product_types.value` (required, unique per tenant). The `pizza` slug is built in (`server/plugins/productTypes/builtInProductTypes.js`, seeded by `ensureBuiltInProductTypes` in onboarding, seeds and `createTestTenant`) and protected from delete and slug changes. Only pizzas count toward a service's inventory, checkout holds and `max_per_order` (`server/plugins/service/ServiceStock.js`); always join types with `joinProductType` there, which also matches `tenant_id`.
- What a customer can order in a service = its published menu's products minus that service's `service_unavailable_products` (per-service "out of stock"). `server/plugins/service/ServiceAvailability.js` is the single source for this; add-to-cart (`CartItemService.assertWithinLimits`) and checkout (`CheckoutService.createCheckout`) both use it.
- Storefront sell-out stats are derived from paid carts, never stored: a service "sold out" when the running total of paid pizzas (by `closed_at`) reaches `inventory_count` (`paidPizzaRunningTotals`/`getSoldOutAt` in `ServiceStock.js`). `GET /services/sellouts` (`ServiceSellouts.js`) ranks the fastest; `GET /services/next` adds `service.sold_out_after_seconds` (null until fully paid, holds don't count) and `most_claimed_product_id`.
- `tenants` table (`server/db/migrations/20251106123100_multi_tenant_foundation.js`): `id`, `name`, `timezone`, `status` (`active`/`suspended`), `created_at`.

## Migration filenames — all `YYYYMMDDHHMMSS_description.js`, sort order IS run order

Every migration filename uses the same zero-padded `YYYYMMDDHHMMSS_description.js` timestamp
prefix, chosen so Knex's plain-string sort of the filenames reproduces the real dependency
order. Keep it that way — give every new migration a timestamp prefix later than the latest
existing one.

This repo used to mix that scheme with old short numeric prefixes (`20_carts.js`,
`96_multi_tenant_foundation.js`), on the incorrect assumption that `migrate:latest` was
unaffected because "it only ever runs the actually-pending set." That's true but irrelevant —
Knex still runs the pending set *in sorted-filename order*, and in ASCII a digit (`0`-`9`) sorts
before `_`, so every `"2025…"`/`"2026…"` timestamped file sorted **before** every old short-
numbered one, regardless of which was actually written or run first. This was invisible in every
environment that already had the early tables from way back, since those migrations were simply
skipped as already-applied — it only surfaced the first time every migration was pending at once,
on the first real production deploy, where it broke immediately: a later migration altering
`carts` ran before the migration that creates `carts`, failing with `relation "carts" does not
exist`. All short-numbered files were renamed to fit the timestamp scheme in their true
dependency order to fix this (git history has the mapping).

Still true regardless of naming scheme: `migrate:down`/`migrate:rollback` determine "the most
recent migration" by this same full-list filename order, not by actual run history, so they can
roll back the wrong migration if filenames and apply-order ever diverge again. If a migration
needs undoing, write a new forward migration that reverses it rather than trusting
`migrate:down`/`rollback` to pick the right file.

## Owner self-service writes to a control-plane table

`tenants` is otherwise SELECT-only to `APP_ROLE`, and only its own row (see the RLS section below), but an owner can update their own tenant's address fields via `GET /tenant` / `PUT /tenant/address` (`server/plugins/tenant/`), and its kitchen pace via `PUT /tenant/kitchen-pace` (20261221120000_kitchen_pace.js extends the grant) — a column-level `GRANT UPDATE (address_line1, ...)` plus a policy scoped to `id = app_current_tenant_id()` (20261102120400_tenant_address_write.js), not a table-level grant. This is the pattern to copy if a future feature needs a narrow, owner-facing write to an otherwise script-only table: grant only the specific columns, never the whole table.

## Product pictures (selloutPizza/specs/006-product-images)

Pictures are written only by `PUT /product/image` (multipart upload) and `DELETE /product/image`. Both go through `server/plugins/products/ProductImageService.js`, which checks the file contents with `sharp`, makes a 1200×900 card and a 160×160 thumb as WebP, and stores them in the public Supabase Storage bucket `product-images` under `{tenant_id}/{product_id}/`. The URLs go in `products.image` / `products.image_thumb`. `ProductService` strips both from the `POST`/`PUT /product` schemas, so the generic routes can't set them, while `image_alt` stays editable there. Storage writes use `SUPABASE_SERVICE_ROLE_KEY` (server only, never in either SPA) through `ProductImageStorage.js`. It imports supabase-js lazily, because a top-level import leaks tslib globals into every lab run. Tests swap Storage for `products/_tests/fakeProductImageStorage.js` via `setProductImageStorage`. Old files are deleted in `onPostResponse` (`runQueuedCleanup`), only for successful requests, because the request transaction commits in `onPreResponse`: deleting earlier could remove files that a rolled-back row still points at. Create the bucket once per environment with `npm run ensure:image-bucket`.

## Admin dashboard reports (selloutPizza/specs/007-admin-dashboard)

`GET /reports/dashboard?range=30d|90d|all` (`server/plugins/reports/`, `adminBearer` only, never the store key) returns every figure on the admin home page in one response. Each section is its own function in `DashboardReport.js` (`kpisFor`, `servicesFor`, `topProductsFor`, `funnelFor`, `customersFor`, `timingFor`, `recentOrdersFor`). They run in the request transaction, so RLS scopes them, `tenants` included. The rules:
- Revenue is pre-tax: `qty × product->>'base_price'` from the item snapshot. Sales tax is summed separately.
- Pizza vs other uses the product's *current* type through `joinProductType`, the same rule as inventory.
- Sell-out time reuses `paidPizzaRunningTotals`, so it always equals `GET /services/sellouts`.
- Ranges are whole local days in `tenants.timezone` (`reportRange.js`). Everything returned is UTC.

`carts.checkout_started_at` is set once in `createCheckoutForCart` and never cleared (`clearSession` keeps it), so the funnel counts cancelled and expired attempts. `tenants.checkout_tracking_since` is when that recording began; the funnel ignores carts created before it.

`npm run seed:dashboard-demo [-- --owner-email <addr>] [--months 3] [--seed 42]` builds the dev-only shop "Demo Pizza (dashboard)". It refuses any other tenant and `NODE_ENV=production`, and re-running regenerates only that shop's data. `--owner-email` invites an owner so the shop can be opened in the admin.

## Refunds (selloutPizza/specs/008-admin-refunds)

`server/plugins/refunds/` (`adminBearer` only) has three routes: `GET /cart/refunds?id=`, `POST /cart/refund/preview` and `POST /cart/refund`. Refunds can be full, by item, or a custom amount.

- **Who decides amounts.** Every amount is computed in `RefundService.js` from what was actually paid, never taken from the admin.
  - `carts.paid_total`/`paid_subtotal` come from the Stripe session at payment. Older orders get them from the PaymentIntent the first time they're refunded.
  - `cart_items.charged_unit_amount` is recorded at checkout, because the cart snapshot's `base_price` can be stale.
  - The maths is in `refundAmounts.js`. Tax is proportional, and refunding every item adds up to exactly `paid_total`.
- **Making a refund.** `createRefund` locks the cart row, checks `request_id` for repeats, records the refund as pending, then calls Stripe with the refund's id as the idempotency key. A Stripe refusal is a 409 `stripe_refund_failed` and rolls everything back.
- **Returning stock.** Only for full and item refunds, only while the service is running, and only for pizzas. It raises `cart_items.restocked_qty`, and every paid-pizza count uses `SOLD_QTY` (`ServiceStock.js`) so returned pizzas are available again.
- **Order state.** `carts.refunded_total`/`refund_state` change in the same transaction. A fully refunded order leaves the kitchen board.
- **Email.** The customer email (Postmark `order-refund`, `npm run create-refund-template`) is sent by an `onPostResponse` hook after the commit (`refundEmails.js`), so a rolled-back refund is never emailed.
- **Refunds made in Stripe.** The webhook handles `charge.refunded`, `charge.refund.updated`, `refund.created`, `refund.updated` and `refund.failed`. `syncFromStripe` finds the cart through `app_payment_intent_cart()` (SECURITY DEFINER), re-reads that payment's refunds from Stripe, and upserts them by Stripe id or `metadata.refund_id`.
  - **These event types must be enabled on the Stripe webhook endpoint** (test and live).
- **Tests.** They swap Stripe for `_tests/fakeStripeRefunds.js` with `setStripeRefundClient`, and emails with `setRefundEmailSender`. `_tests/stripeLive.test.js` is the opt-in real test-mode check (`STRIPE_E2E=1`).
- **Rule.** The generic cart routes can read the refund columns but never write them (`CartService.withoutRefundColumns`).

## Wait estimate

`server/plugins/service/QueueEstimate.js` estimates when a paid order will be ready. It counts the pizzas of earlier unfinished orders in the same service, plus the order's own. Only pizzas count: it uses `pizzaItemsQuery` from `ServiceStock.js` and `SOLD_QTY`, and leaves out fully refunded orders.

- **Pace:** the owner's setting (`tenants.minutes_per_batch` and `oven_capacity`, `PUT /tenant/kitchen-pace`) is used until the service has 3 completed orders. After that it's the service's measured pace, kept within 3× of the setting.
- **In-progress orders:** an order in the oven counts down one bake from when it went in.
- **Where it shows:** `GET /orders/confirmation` spreads the result in (`kitchen_status`, `orders_ahead`, `wait_minutes`, `estimated_ready_at`). The receipt email shows `ready_estimate` (`formatWaitRange`). The checkout code computes it in a savepoint, so it can never fail a paid order.
- **Postmark:** after changing `scripts/createReceiptTemplate.js`, re-run `npm run create-receipt-template` so Postmark has the new template.

## Leaderboard

`GET /leaderboard` (store key, `server/plugins/leaderboard/`) returns the top 10 customers by paid orders, not counting fully refunded ones. A customer is `lower(trim(billing_email))`, as in the dashboard's `customersFor`, and ties go to whoever reached the count first. Only `{ rank, display_name, order_count }` leaves the server. `display_name` is "Greg B.", from the customer's latest named order, or null. `LEADERBOARD_EXCLUDE_EMAILS` keeps the owner's own orders off the board.

## Plugin architecture

Each feature is a plugin under `server/plugins/<name>/`, typically with `Controller`/`Service`/`Model` files extending `server/plugins/base/BaseController.js` / `BaseModel.js`. Routes are registered per-plugin in that plugin's own `index.js`.

## Multi-tenant RLS

Postgres RLS policies key off `tenant_id` + `app_current_tenant_id()`, a SQL function reading the `app.current_tenant_id` Postgres GUC. That GUC is set per-request-transaction in `server/plugins/serverExtensions/index.js`'s `onPreHandler`, which reads `request.auth.credentials.tenant_id` — **strategy-agnostic**: it doesn't care which auth strategy produced those credentials, so any new auth strategy that resolves a `tenant_id` gets full RLS tenant-isolation for free, with no changes needed to `onPreHandler` itself.

The tables a request uses to *find* its tenant (`admin_users`, `tenant_api_keys`, `kitchen_stations`) are queried before tenant context exists, but they are NOT readable on the app connection. `admin_users` and `tenant_api_keys` have RLS on with no app-role policy and no SELECT grant; `kitchen_stations` keeps only `tenant_isolation`, for the owner's station pages. Every pre-tenant lookup goes through one SECURITY DEFINER function that takes the exact key and returns at most one row with only the columns its caller needs (`20261211140000_lookup_tables_definer_functions.js`):
- `app_auth_admin_user(user_id)`: tenant, role, platform-staff flag (`AuthService.verifyAdminToken`)
- `app_auth_api_key(lookup_hash)`: tenant and bcrypt hash of the active key (`AuthService.apiKeyIsValid`)
- `app_auth_kitchen_station(station_code)`: id, tenant, name and PIN hash of the active station (kitchen login)
- `app_auth_kitchen_session(token_sha256)`: id, tenant and name of the station with that live session (`KitchenStationService.validateSessionToken`)

The same pattern as `get_cart_tenant_id`. EXECUTE on all of them is granted to the app role only, and revoked from PUBLIC and Supabase's `anon`/`authenticated`, because Supabase's API can call public-schema functions. A new pre-tenant lookup gets its own narrow function like these, never a read policy on the table. `auth/_tests/lookupTablesRls.test.js` proves the tables are closed.

`tenants` is NOT one of them: it is isolated by `tenant_self_select` (`id = app_current_tenant_id()`, FORCEd; `20261211130000_tenants_row_isolation.js`), so the app role sees only the request's own tenant row, and nothing on a connection with no tenant set. Read it inside the request transaction (`request.app.trx`), or, before a request has one (auth, `/admin/me`, impersonation), through `withTenant(tenantId, fn)` in `server/db/withTenant.js`. The suspended-tenant check in `onPreHandler` runs inside the request transaction for the same reason. `server/plugins/tenant/_tests/tenantsRls.test.js` proves the isolation on the app connection.

## Auth strategies (`server/plugins/serverExtensions/index.js`)

- `adminBearer` — Supabase Auth JWT, verified via JWKS (`AuthService.verifyAdminToken`), resolves `tenant_id`/`role` from `admin_users`. This is `server.auth.default()` — every route is admin-only unless it opts out with `auth: false` or a different strategy.
- `apiKey` — Basic auth for the storefront; bcrypt-compares the presented key against every active `tenant_api_keys` row (`AuthService.apiKeyIsValid`) to resolve `tenant_id`. Fine at the current provisioned scale; not a lookup table pattern.
- Supabase Auth JWTs are verified by JWKS fetched from `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`; platform-staff cross-tenant impersonation goes through an explicit `X-Tenant-Id` header, gated per-route via `options.app.allowPlatformStaffImpersonation`.

## Multi-strategy auth hazard — two `Bearer <token>`-style strategies can't share a route's `strategies: [...]` list

Hapi's `auth: { strategies: [a, b] }` only falls through from `a` to `b` when `a`'s scheme reports "no credentials presented at all" — `@hapi/boom`'s `unauthorized()` only sets the internal `isMissing` flag when called with no message (`Boom.unauthorized(null, 'Bearer')`); calling it with a message (`Boom.unauthorized('Invalid token', 'Bearer')`) does not, and Hapi treats that as a hard stop, never trying the next strategy. `adminBearer` + `apiKey` coexist as a list today only because `apiKey` is Basic auth — a storefront caller never sends an `Authorization: Bearer` header in the first place, so `adminBearer`'s own "header missing/not Bearer" check (which does produce the `isMissing` case) is what actually triggers the fallthrough, not any general multi-strategy mechanism. A second `Bearer`-style strategy (e.g. a kitchen station's opaque token) breaks this: `adminBearer` sees a well-formed `Bearer` header, fails JWT verification with a message, and Hapi stops right there — the second strategy's `authenticate()` never even runs (confirmed by adding a log inside it that never fired). The fix is a single combined scheme that tries both credential types itself (see `adminOrKitchenBearer` in `serverExtensions/index.js`), not a `strategies: [...]` list — do this for any future auth strategy that also uses `Authorization: Bearer`.

## Email

`server/plugins/notifications/NotificationService.js` sends via Postmark, transactional ("outbound") stream only: receipts (`sendReceiptEmail`, fired from `CheckoutService.completeCartFromSession()`), order alerts when a text can't go out, and refunds. The "we're open" email list and its broadcast stream were removed in favour of texts. Templates are managed in Postmark's dashboard and referenced only by alias string — there's no local templates directory. Provisioning is idempotent (create-or-update-by-alias) via scripts named `scripts/create*Template.js` (e.g. `createReceiptTemplate.js`).

## Order alerts by text

When a kitchen ticket moves to `in_progress`, the customer gets an "in the oven" alert with the wait estimate. When it moves to `completed`, they get a "ready" alert. This is `server/plugins/kitchen/kitchenAlerts.js`, called from `PUT /cart/kitchen-status`.

- **Send once:** each stage is claimed in the request transaction with a conditional update on `carts.kitchen_oven_alert_sent_at` / `kitchen_ready_alert_sent_at`. A stage never alerts twice, even if a ticket goes back and forward.
- **After the response:** alerts are sent from `onPostResponse` (registered in the cart plugin).
- **Text first, then email:** it texts `billing_phone` through Twilio (`server/plugins/sms/SmsService.js`, plain `fetch`, no SDK). It falls back to the `order-ready` email (with stage wording from `orderStageWording`) when there's no usable phone, texting isn't configured, or Twilio refuses. Error 21610 means the customer replied STOP.
- **Turning it off:** with no `TWILIO_*` env, texting is off and every alert goes by email.
- **Consent:** the Stripe Checkout consent line is `SMS_CONSENT_TEXT` in `StripeService.js`. Keep it in step with the Twilio sender registration.
- **Tests:** `setKitchenAlertSenders()` / `setSmsClient()` swap in fakes.

## "We're open" texts

`server/plugins/smsSubscribers/` replaced the email list; it uses the same admin paths (`/subscribers`, `/subscribers/count`, `DELETE /subscriber`).

- **Signup:** `POST /subscribers` (form) and `/subscribers/from-order` (the order-complete button) create a `pending` row with the consent text the storefront showed, then text a confirmation. A phone gets one confirmation text per 10 minutes, and an IP gets 10 signups per hour. The reply is the same whatever the number's state.
- **Replies:** `POST /sms/inbound` is Twilio's webhook, checked against `X-Twilio-Signature` over `TWILIO_INBOUND_URL`. It calls the SECURITY DEFINER `sms_subscriber_reply()`: YES confirms, STOP opts out for every shop (Twilio blocks the number anyway), START restores confirmed rows and also confirms pending ones (the storefront tells a customer whose "Reply YES" text never came to text START). A YES that confirms a signup gets the opt-in message registered for the A2P campaign ("Sellout Pizza: You're in! ...", `confirmedText`) as TwiML; a repeat YES and everything else get empty TwiML. Twilio's Advanced Opt-Out answers STOP/HELP/START/UNSTOP, but its opt-in reply only goes to a number that texted STOP before, so it never answers a first YES; keep YES out of its opt-in keywords so nobody gets two replies. It is plpgsql, because a SQL-language version fails on its data-modifying CTE.
- **Sending:** `POST /services/notify` texts `active` rows (`openingTexts.js`), marks Twilio 21610 numbers `opted_out`, and refuses texting outside 8am-8pm shop time (409 `quiet_hours`). Tests set the clock with `setNotifyClock()`.
- **Character set:** `SmsService.toGsm()` swaps typographic punctuation for ASCII, so a text isn't billed as 2-3 segments.
- **Delivery reports:** every text asks Twilio for a StatusCallback to `POST /sms/status` (`statusCallbackUrl()`: `TWILIO_INBOUND_URL` with `/inbound` swapped for `/status`; Twilio signs over that URL). Twilio accepts a text to a number that once replied STOP and only fails it afterwards with error 21610, so this is how the server learns of it: `sms_subscriber_reply(phone, 'blocked')` opts that phone's confirmed rows out (pending rows stay pending). Other failures are only logged.
- **Storefront flags:** `GET /services/next` returns `sms_alerts` (texting configured) and `sms_number` (`TWILIO_FROM_NUMBER`, the number customers text START to; set it alongside the Messaging Service SID), and the order confirmation returns `sms_alerts` (that phone's signup status).

## Web Push (storefront PWA)

`server/plugins/pushSubscriptions/`: `GET /push/public-key`, `POST /push/subscriptions` (upsert on `(tenant_id, endpoint)`) and `POST /push/unsubscribe` use the store key; `GET /push/subscriptions/count` is admin. `push_subscriptions` has the usual `tenant_isolation` RLS (`20261218120000_push_subscriptions.js`). The unsubscribe is a POST body, not a query string, so the endpoint (which lets anyone push to that browser) stays out of URLs and logs.

`POST /services/notify` sends texts and push together (`NotificationController`): the channels are independent, the action is 502 only when *neither* reached anyone, and `notification_sends.sms_count` / `push_count` record each half. Push sends run 10 at a time with a 10s timeout and a 12h TTL (`PushService.js`); 404/410 responses delete the subscription. If every subscription was gone and there are no text subscribers, it's a 200 "nobody to notify" so the deletes commit.

One VAPID key pair (`VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY`/`VAPID_SUBJECT`) serves every tenant; generate with `npm run make-vapid-keys` and don't rotate it casually, since every saved subscription is bound to the public key. Tests swap the sender with `setWebPushClient` (`_tests/fakeWebPush.js`); `PushService.test.js` also builds a real encrypted, VAPID-signed request offline.

## Deployment

Deployed on Render; the blueprint (`render.yaml`) lives in the `selloutPizza` repo's root even though it defines services for all three apps (`strawberry-server`, `strawberry-admin`, and the storefront itself). Check there first for any cross-app deployment/env question.
