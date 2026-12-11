import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';

// Dashboard date ranges (selloutPizza/specs/007-admin-dashboard, research R4). A range is whole
// calendar days in the shop's own time zone, ending with today, so an order at 11:30 pm local
// time lands on that local day. Everything returned is a UTC instant; the admin formats it.

export const RANGE_KEYS = ['30d', '90d', 'all'];
export const DEFAULT_RANGE = '30d';
export const DEFAULT_TIMEZONE = 'America/Los_Angeles';

const RANGE_DAYS = { '30d': 30, '90d': 90 };

export function safeTimezone(timezone) {
    if (!timezone) {
        return DEFAULT_TIMEZONE;
    }

    try {
        new Intl.DateTimeFormat('en-US', { timeZone: timezone });
        return timezone;
    }
    catch {
        return DEFAULT_TIMEZONE;
    }
}

// Calendar arithmetic on a local 'yyyy-MM-dd' date, independent of any time zone or DST
function addDays(ymd, days) {
    const [y, m, d] = ymd.split('-').map(Number);
    const date = new Date(Date.UTC(y, m - 1, d + days));
    return date.toISOString().slice(0, 10);
}

const localMidnight = (ymd, timezone) => fromZonedTime(`${ymd}T00:00:00`, timezone);
const localDay = (instant, timezone) => formatInTimeZone(instant, timezone, 'yyyy-MM-dd');

/**
 * @param {object} args
 * @param {'30d'|'90d'|'all'} args.key
 * @param {string} [args.timezone] the shop's zone; an unknown or missing zone falls back to LA
 * @param {Date} [args.now]
 * @param {Date|null} [args.firstActivityAt] for 'all': the shop's first paid order or service
 * @returns {{ key: string, timezone: string, from: Date, to: Date, previous: { from: Date, to: Date } | null }}
 *   `[from, to)`; `to` is the start of tomorrow, local
 */
export function resolveRange({ key = DEFAULT_RANGE, timezone, now = new Date(), firstActivityAt = null }) {
    const tz = safeTimezone(timezone);
    const today = localDay(now, tz);
    const to = localMidnight(addDays(today, 1), tz);

    if (key === 'all') {
        const firstDay = firstActivityAt ? localDay(firstActivityAt, tz) : today;
        return { key, timezone: tz, from: localMidnight(firstDay, tz), to, previous: null };
    }

    const days = RANGE_DAYS[key];

    if (!days) {
        throw new Error(`Unknown report range "${key}"`);
    }

    const fromDay = addDays(today, 1 - days);
    const from = localMidnight(fromDay, tz);

    return {
        key,
        timezone: tz,
        from,
        to,
        previous: { from: localMidnight(addDays(fromDay, -days), tz), to: from }
    };
}
