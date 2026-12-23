// Text messages through Twilio. Called with fetch
// against Twilio's REST API rather than the twilio package: sending is one POST, and it keeps
// the dependency tree small. Tests swap the client with setSmsClient().
//
// Env: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and either TWILIO_MESSAGING_SERVICE_SID (the
// registered A2P 10DLC / toll-free sender pool) or TWILIO_FROM_NUMBER. With none set, texting
// is off and callers fall back to email.

const TWILIO_API = 'https://api.twilio.com/2010-04-01';

// Twilio's "the recipient replied STOP" error: never retried, the customer opted out
export const TWILIO_OPTED_OUT = 21610;


export class SmsError extends Error {
    constructor(message, { code = null, status = null } = {}) {
        super(message);
        this.name = 'SmsError';
        this.code = code;
        this.status = status;
    }
}


/**
 * Where Twilio reports each text's delivery (POST /sms/status), next to the reply webhook:
 * TWILIO_INBOUND_URL with /inbound swapped for /status. Null without it, and then Twilio isn't
 * asked for reports. Twilio's signature on a report is computed over this exact URL.
 */
export function statusCallbackUrl(env = process.env) {
    const inbound = env.TWILIO_INBOUND_URL;

    return inbound && /\/inbound$/.test(inbound) ? inbound.replace(/\/inbound$/, '/status') : null;
}


/**
 * The number customers text (START, STOP, HELP), shown on the storefront. TWILIO_FROM_NUMBER;
 * set it alongside TWILIO_MESSAGING_SERVICE_SID too (texts still go out through the Messaging
 * Service). Null when texting is off or it isn't set.
 */
export function smsNumber(env = process.env) {
    return isSmsConfigured(env) ? normalizePhone(env.TWILIO_FROM_NUMBER) : null;
}


export function isSmsConfigured(env = process.env) {
    return Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && (env.TWILIO_MESSAGING_SERVICE_SID || env.TWILIO_FROM_NUMBER));
}


/**
 * A phone number in E.164 ("+15555550123"), assuming the US for a 10-digit number. Null when
 * it can't be a real number, so callers fall back to email rather than send to garbage.
 */
export function normalizePhone(raw) {
    const text = String(raw || '').trim();
    const digits = text.replace(/\D/g, '');

    if (text.startsWith('+')) {
        return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
    }

    if (digits.length === 10) {
        return `+1${digits}`;
    }

    if (digits.length === 11 && digits.startsWith('1')) {
        return `+${digits}`;
    }

    return null;
}


// Characters outside the GSM-7 set (curly quotes, dashes, emoji) make a carrier send the whole
// text as UCS-2, which fits 70 characters a segment instead of 160: two or three times the
// cost. Typographic punctuation is swapped for plain ASCII before sending.
const GSM_REPLACEMENTS = [[/[\u2013\u2014]/g, '-'], [/[\u2018\u2019]/g, '\''], [/[\u201C\u201D]/g, '"'], [/\u2026/g, '...']];

export function toGsm(text) {
    return GSM_REPLACEMENTS.reduce((out, [pattern, plain]) => out.replace(pattern, plain), String(text));
}


const twilioClient = {
    async send({ to, body }) {
        const sid = process.env.TWILIO_ACCOUNT_SID;
        const auth = Buffer.from(`${sid}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
        const form = new URLSearchParams({ To: to, Body: body });

        if (process.env.TWILIO_MESSAGING_SERVICE_SID) {
            form.set('MessagingServiceSid', process.env.TWILIO_MESSAGING_SERVICE_SID);
        }
        else {
            form.set('From', process.env.TWILIO_FROM_NUMBER);
        }

        const callback = statusCallbackUrl();
        if (callback) {
            form.set('StatusCallback', callback);
        }

        const res = await fetch(`${TWILIO_API}/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
            method: 'POST',
            headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            body: form,
            signal: AbortSignal.timeout(10000)
        });

        const json = await res.json().catch(() => ({}));

        if (!res.ok) {
            throw new SmsError(json.message || `Twilio responded ${res.status}`, { code: json.code ?? null, status: res.status });
        }

        return { sid: json.sid };
    }
};

let _client = twilioClient;

// Tests capture texts instead of calling Twilio; passing nothing restores the real client
export function setSmsClient(client) {
    _client = client || twilioClient;
}


/**
 * Sends one text. Throws SmsError when texting is off, the number is unusable, or Twilio
 * refuses it (`code` TWILIO_OPTED_OUT when the customer replied STOP).
 */
export async function sendSms({ to, body }) {
    if (_client === twilioClient && !isSmsConfigured()) {
        throw new SmsError('Texting is not configured');
    }

    const phone = normalizePhone(to);

    if (!phone) {
        throw new SmsError('Not a usable phone number');
    }

    return _client.send({ to: phone, body: toGsm(body) });
}
