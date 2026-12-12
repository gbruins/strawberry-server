import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import BaseService from '../base/BaseService.js';
import KitchenStationModel from './KitchenStationModel.js';
import db from '../../db/knex.js';

// Avoids 0/O and 1/I — this is read off a kitchen tablet, sometimes handwritten by an owner
// setting up a new station, so visually-ambiguous characters are worth the smaller alphabet.
const STATION_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const STATION_CODE_LENGTH = 6;
const SESSION_TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // one shift

function generateStationCode() {
    let code = '';

    for (let i = 0; i < STATION_CODE_LENGTH; i++) {
        code += STATION_CODE_ALPHABET[crypto.randomInt(STATION_CODE_ALPHABET.length)];
    }

    return code;
}

function hashToken(token) {
    return crypto.createHash('sha256').update(token).digest('hex');
}

const UNIQUE_VIOLATION = '23505';

export default class KitchenStationService extends BaseService {

    constructor() {
        super(new KitchenStationModel());
    }


    /**
     * Creates a station under the caller's own resolved tenant (never client-settable — same
     * rule as every other BaseService.create() caller). `pin` is the owner-chosen PIN; only its
     * bcrypt hash is ever persisted. Returns the plaintext station_code (not secret on its own —
     * knowing it alone grants nothing without the PIN — but there's no DB column holding it
     * in plaintext to read back out beyond the row itself).
     *
     * `generateCode` exists so tests can force a collision.
     *
     * @returns {Promise<{ id: string, name: string, station_code: string }>}
     */
    async createStation({ tenantId, name, pin, trx = db, generateCode = generateStationCode }) {
        const pinHash = await bcrypt.hash(pin, 10);

        // Retried rather than pre-checked-then-inserted: a pre-check has a race between two
        // concurrent creations picking the same code, and it couldn't see other shops' codes
        // anyway (RLS). station_code's own UNIQUE constraint (20261102120200_kitchen_stations.js)
        // is what actually prevents a collision. Each attempt runs in its own savepoint (a knex
        // transaction inside the request's transaction): a failed insert aborts the whole
        // Postgres transaction otherwise, so the retry would fail with "current transaction is
        // aborted" and the request with it.
        for (let attempt = 0; attempt < 5; attempt++) {
            const stationCode = generateCode();

            try {
                return await trx.transaction(async (savepoint) => {
                    const [row] = await savepoint('kitchen_stations')
                        .insert({ tenant_id: tenantId, name, station_code: stationCode, pin_hash: pinHash })
                        .returning(['id', 'name', 'station_code']);

                    return row;
                });
            }
            catch (err) {
                if (err.code !== UNIQUE_VIOLATION) {
                    throw err;
                }
            }
        }

        throw new Error('Could not generate a unique station code');
    }


    /**
     * Rotates a station's PIN and forces any existing session to re-login (turnover case — an
     * ex-staff member's tablet should not keep working just because it was never logged out).
     */
    async rotatePin({ id, pin, trx = db }) {
        const pinHash = await bcrypt.hash(pin, 10);

        await trx('kitchen_stations')
            .where({ id })
            .update({ pin_hash: pinHash, session_token_hash: null, session_expires_at: null });
    }


    async revoke({ id, trx = db }) {
        await trx('kitchen_stations')
            .where({ id })
            .update({ revoked_at: trx.fn.now(), session_token_hash: null, session_expires_at: null });
    }


    /**
     * Looks up an active station by its public code with no tenant context yet (the login
     * request is what establishes the tenant). kitchen_stations is closed to reads outside a
     * tenant's own context, so this goes through app_auth_kitchen_station, which returns only
     * that one station's id, tenant, name and PIN hash
     * (20261211140000_lookup_tables_definer_functions.js).
     *
     * @returns {Promise<{ id: string, tenant_id: string, name: string, pin_hash: string }|undefined>}
     */
    async findActiveByCode(stationCode) {
        const { rows } = await db.raw('SELECT * FROM app_auth_kitchen_station(?)', [stationCode]);
        return rows[0];
    }


    /**
     * Verifies a PIN against the given (already-identified) station.
     */
    async verifyPin(stationId, pin, trx = db) {
        const row = await trx('kitchen_stations').where({ id: stationId }).whereNull('revoked_at').first('pin_hash');
        return !!row && bcrypt.compare(pin, row.pin_hash);
    }


    /**
     * Issues a new opaque session token for a station whose PIN was just verified. Only the
     * bcrypt hash is persisted — same pattern as CartService.createWithToken's cart_token.
     * This write needs the tenant GUC set to the station's own tenant_id even though the login
     * request itself carries no auth credentials yet to have had onPreHandler set it — callers
     * must open/scope `trx` for that themselves (see KitchenStationController.sessionHandler).
     *
     * @returns {Promise<string>} the plaintext token, given to the caller exactly once
     */
    async issueSession(stationId, trx) {
        const token = crypto.randomBytes(32).toString('base64url');

        await trx('kitchen_stations')
            .where({ id: stationId })
            .update({
                session_token_hash: hashToken(token),
                session_expires_at: new Date(Date.now() + SESSION_TOKEN_TTL_MS)
            });

        return token;
    }


    /**
     * Resolves an opaque station_session_token to its station, with no tenant context yet (this
     * is how the request's tenant gets resolved). Only the token's SHA-256 is stored, so the
     * lookup is an exact match on that hash through app_auth_kitchen_session, which returns just
     * that active, unexpired station's id, tenant and name
     * (20261211140000_lookup_tables_definer_functions.js). The token is 256 random bits, so an
     * indexed equality on its hash leaks nothing useful by timing.
     *
     * @returns {Promise<{ id: string, tenant_id: string, name: string }|null>}
     */
    async validateSessionToken(token) {
        if (!token) {
            return null;
        }

        const { rows } = await db.raw('SELECT * FROM app_auth_kitchen_session(?)', [hashToken(token)]);
        return rows[0] ?? null;
    }

}
