import bcrypt from 'bcryptjs';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import BaseService from '../base/BaseService.js';
import db from '../../db/knex.js';
import { sha256Hex } from '../../utils/utils.js';
import { withTenant } from '../../db/withTenant.js';

// Lazily created so a missing SUPABASE_URL doesn't crash module load before T001's project
// exists — only matters once a request actually presents a bearer token.
let _jwks;
function getJwks() {
    if (!_jwks) {
        if (!process.env.SUPABASE_URL) {
            throw new Error('SUPABASE_URL is not set');
        }
        _jwks = createRemoteJWKSet(new URL(`${process.env.SUPABASE_URL}/auth/v1/.well-known/jwks.json`));
    }
    return _jwks;
}

// Distinguishes "token is invalid/expired" (401) from "token is genuinely valid but there's no
// admin_users row for this person" (403) — contracts/admin-auth.md specifies different status
// codes for these, and they need to stay distinguishable past this function's boundary (found
// by independent QA review: both cases were being collapsed into the same 401).
export class AdminUserNotFoundError extends Error {}

export default class AuthService extends BaseService {

    constructor() {
        super();
    }


    /**
     * Verifies a Supabase Auth JWT (contracts/admin-auth.md) and resolves it to this app's
     * own authorization context via the admin_users table — Supabase Auth answers "who is
     * this", admin_users answers "what tenant/role do they have" (research.md #4).
     *
     * Platform staff (`is_platform_staff = true`, `tenant_id = null`) may act "as" a tenant for
     * support via an explicit `X-Tenant-Id` header (contracts/tenant-resolution.md) — logged
     * distinctly from a normal owner request (spec Edge Cases: audit distinction). This only
     * resolves *who the request claims to act as*; whether a given ROUTE actually allows
     * impersonation at all is enforced separately in serverExtensions' onPreHandler, which has
     * access to the route's own config — AuthService has no notion of "which route is this."
     *
     * @param {string} token - the raw JWT from an `Authorization: Bearer <token>` header
     * @param {string|undefined} impersonateTenantId - the `X-Tenant-Id` header, if present
     * @returns {Promise<{id: string, tenant_id: string|null, role: string|null, is_platform_staff: boolean, impersonating: boolean}>}
     * @throws if the token is missing/invalid/expired, no matching admin_users row exists, or
     *         an `X-Tenant-Id` is given that doesn't match a real tenant
     */
    async verifyAdminToken(token, impersonateTenantId) {
        const { payload } = await jwtVerify(token, getJwks(), {
            issuer: `${process.env.SUPABASE_URL}/auth/v1`,
            audience: process.env.SUPABASE_JWT_AUD || 'authenticated'
        });

        // admin_users is closed to direct reads; this function returns just this user's row
        // (20261211140000_lookup_tables_definer_functions.js)
        const { rows: [adminUser] } = await db.raw('SELECT * FROM app_auth_admin_user(?)', [payload.sub]);

        if (!adminUser) {
            throw new AdminUserNotFoundError(`No admin_users row for Supabase user ${payload.sub}`);
        }

        // Owners already have exactly one tenant — an X-Tenant-Id header from a non-platform-
        // staff account is simply ignored, never honored, regardless of its value.
        if (adminUser.tenant_id || !adminUser.is_platform_staff || !impersonateTenantId) {
            return { id: payload.sub, email: payload.email ?? null, ...adminUser, impersonating: false };
        }

        // A malformed id is "not a real tenant", not a database cast error
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(impersonateTenantId));

        // `tenants` is RLS-isolated, so look the target up inside its own tenant context
        const targetTenant = isUuid
            ? await withTenant(impersonateTenantId, (trx) => trx('tenants').select('id').where({ id: impersonateTenantId }).first())
            : null;

        if (!targetTenant) {
            throw new AdminUserNotFoundError(`X-Tenant-Id ${impersonateTenantId} does not match a real tenant`);
        }

        global.logger.info('Platform staff impersonation', {
            meta: { platformStaffId: payload.sub, actingAsTenantId: impersonateTenantId }
        });

        return {
            id: payload.sub,
            email: payload.email ?? null,
            tenant_id: impersonateTenantId,
            role: adminUser.role,
            is_platform_staff: true,
            impersonating: true
        };
    }


    async getTenant(tenantId) {
        if (!tenantId) {
            return null;
        }

        // `tenants` is RLS-isolated: read it inside the tenant's own context
        const tenant = await withTenant(tenantId, (trx) => trx('tenants').select('name', 'timezone').where({ id: tenantId }).first());
        return tenant || null;
    }


    /**
     * Validates a storefront's Basic-auth API key and resolves which tenant it belongs to —
     * the key alone identifies the tenant, no domain/hostname involved (research.md #9).
     * `lookup_hash` (plain SHA-256, `tenant_api_keys_lookup_hash_unique` —
     * 20261106140000_tenant_api_keys_lookup_hash.js) narrows this to a single indexed row
     * instead of bcrypt-comparing every active key in turn; bcrypt still verifies that one
     * candidate, so a presented key must match both to succeed.
     *
     * @returns {Promise<{isValid: boolean, tenantId: string|null}>}
     */
    async apiKeyIsValid(userId, apiKey) {
        try {
            if (!userId || !apiKey) {
                global.logger.error('AuthService:apiKeyIsValid - FAILED');
                return { isValid: false, tenantId: null };
            }

            // tenant_api_keys is closed to direct reads; this function returns just the one
            // active key with this lookup hash (20261211140000_lookup_tables_definer_functions.js)
            const { rows: [candidate] } = await db.raw('SELECT * FROM app_auth_api_key(?)', [sha256Hex(apiKey)]);

            if (candidate && await bcrypt.compare(apiKey, candidate.key_hash)) {
                return { isValid: true, tenantId: candidate.tenant_id };
            }

            global.logger.error('AuthService:apiKeyIsValid - FAILED - no active key matched');
            return { isValid: false, tenantId: null };
        }
        catch(err) {
            global.logger.error(err);
            return { isValid: false, tenantId: null };
        }
    }

}
