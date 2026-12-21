import Boom from '@hapi/boom';
import isObject from 'lodash.isobject';
import AuthService, { AdminUserNotFoundError } from '../auth/AuthService.js';
import KitchenStationService from '../kitchen/KitchenStationService.js';
import db from '../../db/knex.js';

// Rolls back a request's transaction if onPreResponse never closed it. A handler still running
// for a client that has gone just gets errors from its next query; its writes were never going
// to be committed anyway.
async function rollbackOpenTrx(request) {
    const trx = request.app.trx;

    if (!trx || trx.isCompleted()) {
        return;
    }

    try {
        await trx.rollback();
    }
    catch (err) {
        global.logger.error(err);
    }
}

export const serverExtensionsPlugin = {
    name: 'serverExtensionsPlugin',
    version: '1.0.0',
    register: async function (server, options) {

        const isProd = process.env.NODE_ENV === 'production';
        const AuthSvc = new AuthService();
        const KitchenStationSvc = new KitchenStationService();

        // Basic auth for store API usage — the key alone resolves which tenant a storefront
        // request belongs to (contracts/tenant-resolution.md), attached to credentials here
        // so onPreHandler below can open that tenant's transaction.
        server.auth.strategy('apiKey', 'basic', {
            validate: async (request, userId, api_key) => {
                const { isValid, tenantId } = await AuthSvc.apiKeyIsValid(userId, api_key);

                return {
                    isValid,
                    credentials: isValid ? { userId, tenant_id: tenantId } : {}
                };
            }
        });


        // --- Admin auth: Supabase Auth JWT, verified server-side (contracts/admin-auth.md) ---
        // Replaces the old cookie-session strategy. Hand-rolled scheme (not a package) since
        // verification is just "check the Authorization header, call AuthService" — matches
        // this codebase's existing style of hand-rolling apiKeyIsValid() above rather than
        // pulling in a dependency for something this small.
        server.auth.scheme('bearer-jwt', (server, options) => ({
            authenticate: async (request, h) => {
                const header = request.headers.authorization;

                if (!header || !header.startsWith('Bearer ')) {
                    throw Boom.unauthorized(null, 'Bearer');
                }

                try {
                    const credentials = await options.validate(header.slice(7), request);
                    return h.authenticated({ credentials });
                }
                catch (err) {
                    global.logger.error(err);

                    // contracts/admin-auth.md distinguishes these: a valid, successfully
                    // verified token with no admin_users row is 403 (who you are is fine, you
                    // just have no authorization here), not 401 (invalid/expired token) —
                    // found and fixed after independent QA review flagged both were
                    // collapsing into the same 401.
                    if (err instanceof AdminUserNotFoundError) {
                        throw Boom.forbidden('No admin account for this user');
                    }

                    throw Boom.unauthorized('Invalid token', 'Bearer');
                }
            }
        }));

        server.auth.strategy('adminBearer', 'bearer-jwt', {
            validate: (token, request) => AuthSvc.verifyAdminToken(token, request.headers['x-tenant-id'])
        });


        // --- Kitchen station auth: opaque shift-session token, shared-PIN login (Kitchen
        // Display System) --- A sibling scheme to bearer-jwt above, but there's no JWT to
        // verify here — just an opaque token whose SHA-256 is looked up through
        // app_auth_kitchen_session (KitchenStationService.validateSessionToken). Resolves `role: 'kitchen'`
        // credentials with a `tenant_id`, so onPreHandler below (which only ever reads
        // `credentials.tenant_id`, never which strategy produced it) gives this full RLS
        // tenant-isolation for free.
        server.auth.scheme('bearer-opaque', (server, options) => ({
            authenticate: async (request, h) => {
                const header = request.headers.authorization;

                if (!header || !header.startsWith('Bearer ')) {
                    throw Boom.unauthorized(null, 'Bearer');
                }

                const station = await options.validate(header.slice(7));

                if (!station) {
                    throw Boom.unauthorized('Invalid or expired station session', 'Bearer');
                }

                return h.authenticated({
                    credentials: { station_id: station.id, tenant_id: station.tenant_id, role: 'kitchen' }
                });
            }
        }));

        server.auth.strategy('stationBearer', 'bearer-opaque', {
            validate: (token) => KitchenStationSvc.validateSessionToken(token)
        });


        // --- Combined strategy for the handful of routes a kitchen station AND an owner both
        // need to call (GET /kitchen/tickets, PUT /cart/kitchen-status) ---
        //
        // This is NOT just `auth: { strategies: ['adminBearer', 'stationBearer'] }`, because
        // Hapi's multi-strategy fallthrough only tries the next strategy when a scheme reports
        // "no credentials were presented at all" (Boom.unauthorized with no message — Boom sets
        // `isMissing = true` only in that case, found by reading @hapi/boom's own unauthorized()
        // source). adminBearer's own "header is missing/not Bearer" check does hit that path,
        // which is why adminBearer+apiKey already coexist fine (the storefront never sends a
        // Bearer header, so apiKey is always reached). But a station token IS a `Bearer <token>`
        // header — adminBearer sees a well-formed Bearer header, tries to verify it as a JWT,
        // and fails with a MESSAGE ("Invalid token"), which Boom does NOT mark as missing — so
        // Hapi stops right there and never tries stationBearer at all. Confirmed empirically:
        // a valid station token hit this exact wall with "Invalid token", and adding a
        // console.log inside bearer-opaque's authenticate() never fired for that request.
        //
        // Trying both inside ONE scheme sidesteps Hapi's fallthrough semantics entirely rather
        // than fighting them.
        server.auth.scheme('bearer-admin-or-kitchen', (server, options) => ({
            authenticate: async (request, h) => {
                const header = request.headers.authorization;

                if (!header || !header.startsWith('Bearer ')) {
                    throw Boom.unauthorized(null, 'Bearer');
                }

                const token = header.slice(7);

                try {
                    const credentials = await AuthSvc.verifyAdminToken(token, request.headers['x-tenant-id']);
                    return h.authenticated({ credentials });
                }
                catch (err) {
                    if (err instanceof AdminUserNotFoundError) {
                        throw Boom.forbidden('No admin account for this user');
                    }
                    // Not a valid admin JWT — fall through and try it as a station token.
                }

                const station = await KitchenStationSvc.validateSessionToken(token);

                if (!station) {
                    throw Boom.unauthorized('Invalid token', 'Bearer');
                }

                return h.authenticated({
                    credentials: { station_id: station.id, tenant_id: station.tenant_id, role: 'kitchen' }
                });
            }
        }));

        server.auth.strategy('adminOrKitchenBearer', 'bearer-admin-or-kitchen', {});


        // https://hapi.dev/tutorials/auth/?lang=en_US#default
        // Deny by default: routes are admin-only unless they declare their own auth.
        // `/auth/login` and `/auth/logout` declare `auth: false` themselves (server/plugins/auth/index.js)
        // and are unaffected by this default either way.
        server.auth.default('adminBearer');

        server.decorate('toolkit', 'apiSuccess', function (responseData) {
            const response = {};
            response.data = isObject(responseData) && responseData.hasOwnProperty('data')
                ? responseData.data
                : responseData;

            if(isObject(responseData) && responseData.hasOwnProperty('pagination')) {
                response.pagination = responseData.pagination;
            }

            return this.response(response);
        });


        // Updates the response output with a 'data' property if a data
        // property also exists in the Boom error
        server.ext('onPreResponse', (request, h) => {
            const response = request.response;

            if (!response.isBoom || !response.hasOwnProperty('output')) {
                return h.continue;
            }

            const is4xx = response.output.statusCode >= 400 && response.output.statusCode < 500;

            if (is4xx && response.data) {
                response.output.payload.data = response.data;
            }

            return h.continue;
        });


        // --- Multi-tenant Row-Level Security context (specs/004-multi-tenant-supabase) ---
        //
        // Postgres RLS policies on tenant-scoped tables read `current_setting('app.current_tenant_id', true)`.
        // That setting only exists for the lifetime of a transaction set via `SET LOCAL`, so every
        // request that touches tenant-scoped data must run its queries inside one transaction that
        // we open here and commit/rollback in onPreResponse below. BaseService/BaseController thread
        // this transaction through as `config.trx` / `request.app.trx` rather than relying on
        // AsyncLocalStorage, because Hapi's extension points don't give middleware a `next()` it
        // calls itself — onPreHandler returning `h.continue` hands control back to Hapi's own
        // lifecycle loop, so a later route handler is not a nested continuation of this callback and
        // would not see ALS context set here.
        //
        // Routes with no resolved tenant_id (no auth, or platform-staff with no X-Tenant-Id) simply
        // run without a trx; BaseService falls back to the bare `db` singleton in that case.
        server.ext('onPreHandler', async (request, h) => {
            const credentials = request.auth?.credentials;
            const tenantId = credentials?.tenant_id;

            // contracts/tenant-resolution.md: a route must explicitly opt in
            // (`options.app.allowPlatformStaffImpersonation = true`) before an X-Tenant-Id
            // impersonation resolved by AuthService.verifyAdminToken is honored at all — no
            // route opts in yet (no support-UI feature exists to send the header from), so
            // today this only matters once one does.
            if (credentials?.impersonating && !request.route.settings.app?.allowPlatformStaffImpersonation) {
                throw Boom.forbidden('This route does not allow platform-staff cross-tenant access');
            }

            if (!tenantId) {
                return h.continue;
            }

            const trx = await db.transaction();
            let tenantRow;

            try {
                // Postgres's SET command does not accept protocol-level bind parameters at all
                // (confirmed by hitting "syntax error at or near $1" using SET LOCAL ... = ?).
                // set_config() is a regular function call, so it takes a real bind parameter;
                // its third argument (true) scopes the setting to the current transaction, the
                // same as SET LOCAL.
                await trx.raw('SELECT set_config(?, ?, true)', ['app.current_tenant_id', tenantId]);

                // `tenants` is RLS-isolated (20261211130000_tenants_row_isolation.js), so the
                // tenant's own row is only visible once the context above is set
                tenantRow = await trx('tenants').where({ id: tenantId }).first('status');
            }
            catch (err) {
                await trx.rollback();
                global.logger.error(err);
                throw Boom.badImplementation();
            }

            // Suspended tenants are rejected before any handler runs, for both the admin and
            // storefront paths alike (spec Edge Cases: "what happens when a tenant is
            // deactivated or suspended") — this is the one place both resolution paths converge
            // on a single tenantId, so the check lives here rather than duplicated in both
            // AuthService.verifyAdminToken and AuthService.apiKeyIsValid.
            if (tenantRow?.status === 'suspended') {
                await trx.rollback();
                throw Boom.forbidden('This tenant has been suspended');
            }

            request.app.trx = trx;
            request.app.tenantId = tenantId;

            // The client may have gone while the transaction was opening. Hapi has then already
            // finished the request (see the 'response' listener below), so nothing else would close it.
            if (request.app.finished) {
                await rollbackOpenTrx(request);
            }

            return h.continue;
        });

        // Hapi skips onPreResponse when the client disconnects mid-request (a dropped phone
        // connection, a closed tab), but always emits 'response'. Without this, that request's
        // transaction stayed open forever: it held its pooled connection and its locks, and
        // blocked migrations that alter `tenants` until the server restarted.
        server.events.on('response', (request) => {
            request.app.finished = true;
            rollbackOpenTrx(request);
        });

        server.ext('onPreResponse', async (request, h) => {
            const trx = request.app.trx;

            if (!trx) {
                return h.continue;
            }

            if (request.response.isBoom) {
                try {
                    await trx.rollback();
                }
                catch (err) {
                    global.logger.error(err);
                }

                return h.continue;
            }

            try {
                await trx.commit();
                return h.continue;
            }
            catch (err) {
                // A failed commit must not let the already-computed success response through —
                // the client would be told the write succeeded when it didn't. Best-effort
                // rollback for cleanliness (commit failing can itself leave the transaction
                // already aborted, so this may be a no-op); either way, report the failure.
                global.logger.error(err);

                try {
                    await trx.rollback();
                }
                catch (rollbackErr) {
                    global.logger.error(rollbackErr);
                }

                return Boom.badImplementation();
            }
        });
    }
};
