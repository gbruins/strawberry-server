import crypto from 'node:crypto';
import db from '../../db/knex.js';
import { normalizePhone } from '../sms/SmsService.js';

// Twilio's webhook for texts customers send back:
// YES confirms a pending signup, STOP opts out, START opts back in. Twilio itself also honors
// STOP/START at the carrier level and sends its own replies to those, so this only answers a YES
// that confirms a signup. (Twilio's opt-in reply only goes to a number that texted STOP before,
// so it never answers a first YES; YES is kept out of its opt-in keywords so it can't answer twice.)
//
// No tenant context: Twilio doesn't know about shops. sms_subscriber_reply() (SECURITY
// DEFINER, 20261223120000_sms_subscribers.js) changes only the replying phone's rows.

const KEYWORDS = {
    confirm: ['YES', 'Y'],
    stop: ['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'OPTOUT', 'REVOKE'],
    start: ['START', 'UNSTOP']
};

/** 'confirm', 'stop', 'start' or null for anything else */
export function replyAction(body) {
    const word = String(body || '').trim().toUpperCase().replace(/[^A-Z]/g, '');

    return Object.keys(KEYWORDS).find((action) => KEYWORDS[action].includes(word)) || null;
}


/**
 * Twilio's X-Twilio-Signature: HMAC-SHA1, keyed by the auth token, over the exact webhook URL
 * followed by every POST parameter as name+value, sorted by name, base64-encoded.
 * https://www.twilio.com/docs/usage/security#validating-requests
 */
export function twilioSignature(authToken, url, params = {}) {
    const data = Object.keys(params).sort().reduce((acc, key) => acc + key + (params[key] ?? ''), url);

    return crypto.createHmac('sha1', authToken).update(Buffer.from(data, 'utf-8')).digest('base64');
}


export function isValidTwilioRequest({ signature, url, params, authToken }) {
    if (!signature || !url || !authToken) {
        return false;
    }

    const expected = Buffer.from(twilioSignature(authToken, url, params));
    const given = Buffer.from(String(signature));

    return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}


function escapeXml(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** TwiML: an empty response, or one reply message */
export function twiml(message = null) {
    return `<?xml version="1.0" encoding="UTF-8"?><Response>${message ? `<Message>${escapeXml(message)}</Message>` : ''}</Response>`;
}

/**
 * The opt-in confirmation, worded as registered for the A2P campaign (and as Twilio's own opt-in
 * reply to START/UNSTOP in the Messaging Service's Opt-Out Management).
 */
export function confirmedText(tenantNames) {
    return `${tenantNames.join(' and ')}: You're in! We'll text you when we open for orders. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to opt out.`;
}


/**
 * Applies one reply to the phone's signups. Returns the text to send back: the opt-in
 * confirmation when a YES confirmed at least one pending signup, otherwise null (a repeat YES,
 * STOP and START get no reply from us; Twilio answers STOP/START itself).
 */
export async function handleReply({ from, body }, knex = db) {
    const action = replyAction(body);
    const phone = normalizePhone(from);

    if (!action || !phone) {
        return null;
    }

    const { rows } = await knex.raw('SELECT name FROM sms_subscriber_reply(?, ?) AS name', [phone, action]);
    const names = rows.map((row) => row.name);

    global.logger.info('SMS reply', { meta: { action, shops: names.length } });

    return action === 'confirm' && names.length ? confirmedText(names) : null;
}
