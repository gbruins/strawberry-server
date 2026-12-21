import postmark from 'postmark';
import { formatInTimeZone } from 'date-fns-tz';
import { getStorefrontUrl } from '../../utils/storefrontUrl.js';

// Not cached as a module-level singleton: a fresh client is cheap to construct (no connection
// pooling to lose), and this way a changed POSTMARK_API_KEY always takes effect immediately —
// relevant for tests, which use Postmark's own "POSTMARK_API_TEST" sandbox token (accepted by
// Postmark's real API, processed normally, but never actually delivers mail) to exercise this
// real code path without needing the live account from T002 set up yet.
function getClient() {
    if (!process.env.POSTMARK_API_KEY) {
        throw new Error('POSTMARK_API_KEY is not set');
    }
    // A notify call holds the request's own Postgres transaction open for as long as this call
    // takes (research.md #2 — awaited, not fire-and-forget) — the postmark client's own default
    // timeout is 60s (found by QA review), which could otherwise tie up one of this app's 10
    // pooled connections for a full minute per slow/hanging call during a real Postmark outage.
    return new postmark.ServerClient(process.env.POSTMARK_API_KEY, { timeout: 10 });
}

export function formatWindow(service, timezone) {
    const fmt = 'EEEE, MMMM d \'at\' h:mm a zzz';
    const start = formatInTimeZone(new Date(service.start_at), timezone, fmt);

    if (!service.end_at) {
        return start;
    }

    const end = formatInTimeZone(new Date(service.end_at), timezone, 'h:mm a zzz');
    return `${start} – ${end}`;
}

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * The tenant's pickup address as display lines (street, unit, "City, ST 12345"), plus its phone
 * number, or null when no address is on file. Tenants had no address before
 * 20261102120100_tenant_address.js and may still not have one, so callers leave the address
 * out instead of failing.
 *
 * @param {{ address_line1?: string, address_line2?: string, address_city?: string,
 *   address_state?: string, address_postal_code?: string, address_phone?: string }} tenant
 */
export function formatTenantAddress(tenant = {}) {
    const cityStateZip = [
        [tenant.address_city, tenant.address_state].filter(Boolean).join(', '),
        tenant.address_postal_code
    ].filter(Boolean).join(' ');

    if (!tenant.address_line1 && !cityStateZip) {
        return null;
    }

    return {
        line1: tenant.address_line1 || '',
        line2: tenant.address_line2 || '',
        cityStateZip,
        phone: tenant.address_phone || ''
    };
}

// "https://www.selloutpizza.com" reads as "selloutpizza.com" in the email body, while the link
// itself still goes to the full storefront URL
function displayHost(url) {
    try {
        return new URL(url).hostname.replace(/^www\./, '');
    }
    catch {
        return url;
    }
}

/**
 * The subject and bodies of the "we're open" email. No "Order now" button: staff often send
 * this before the service starts, when ordering isn't possible yet, so the link only invites
 * people to look at the menu and order once it opens.
 *
 * @param {{ service: object, tenant: object, storefrontUrl: string }} args
 * @returns {{ subject: string, textBody: string, htmlBody: string }}
 */
export function buildOpeningEmail({ service, tenant, storefrontUrl }) {
    const windowText = formatWindow(service, tenant.timezone);
    const host = displayHost(storefrontUrl);
    const address = formatTenantAddress(tenant);
    const nudge = 'Pizzas are limited, so order early before we sell out.';
    const addressLines = address
        ? [address.line1, address.line2, address.cityStateZip].filter(Boolean)
        : [];

    const subject = `${tenant.name} is open ${windowText}`;

    const text = [
        `${tenant.name} is open: ${windowText}`,
        service.notes || null,
        `See the menu and place your order at ${host}:\n${storefrontUrl}`,
        nudge,
        address ? ['Pickup at:', ...addressLines, address.phone].filter(Boolean).join('\n') : null
    ];

    const p = 'margin:0 0 16px;';
    const html = [
        `<p style="${p}">${escapeHtml(tenant.name)} is open:</p>`,
        `<p style="${p}font-size:18px;"><strong>${escapeHtml(windowText)}</strong></p>`,
        service.notes ? `<p style="${p}white-space:pre-line;">${escapeHtml(service.notes)}</p>` : null,
        `<p style="${p}">See the menu and place your order at <a href="${escapeHtml(storefrontUrl)}" style="color:#c2410c;font-weight:bold;">${escapeHtml(host)}</a></p>`,
        `<p style="${p}">${escapeHtml(nudge)}</p>`,
        address
            ? `<p style="${p}"><strong>Pickup at:</strong><br>${[...addressLines, address.phone].filter(Boolean).map(escapeHtml).join('<br>')}</p>`
            : null
    ];

    return {
        subject,
        textBody: text.filter(Boolean).join('\n\n'),
        htmlBody: `<div style="max-width:560px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:16px;line-height:1.5;color:#1f2937;">${html.filter(Boolean).join('')}</div>`
    };
}

/**
 * Sends one "we're open" notification to every given recipient via Postmark's Broadcast
 * message stream (research.md #1) — never the transactional stream. Returns per-recipient
 * success/failure (Postmark's Batch API reports each message individually) so a caller can
 * log partial failures without treating the whole send as failed.
 *
 * @param {{ service: object, tenant: { name: string, timezone: string }, recipients: string[] }} args
 */
export async function sendOpeningNotification({ service, tenant, recipients }) {
    if (!recipients.length) {
        return [];
    }

    const { subject, textBody, htmlBody } = buildOpeningEmail({ service, tenant, storefrontUrl: getStorefrontUrl() });

    const messages = recipients.map((email) => ({
        From: process.env.EMAIL_INFO,
        To: email,
        Subject: subject,
        TextBody: textBody,
        HtmlBody: htmlBody,
        MessageStream: 'broadcast'
    }));

    const results = await getClient().sendEmailBatch(messages);

    // Correlate by index against the original `recipients`, not `result.To` — found by QA
    // review: Postmark's batch API omits `To` entirely on a failed entry (only a successful
    // one includes it), so logging result.email for a failure always logged `undefined`,
    // losing the one piece of information partial-failure logging exists to provide. The
    // batch API preserves request order, so index correlation is reliable.
    return results.map((result, i) => ({
        email: recipients[i],
        success: result.ErrorCode === 0,
        message: result.Message
    }));
}

/**
 * "10–15 minutes" for a wait estimate (selloutPizza/specs/009-wait-estimate): the 5-minute
 * window the estimate falls in, never below "5–10". The storefront's OrderEta shows the same
 * range. Null when there's no estimate.
 */
export function formatWaitRange(minutes) {
    if (!Number.isFinite(minutes)) {
        return null;
    }

    const low = Math.max(5, Math.floor(minutes / 5) * 5);

    return `${low}–${low + 5} minutes`;
}

function formatCurrency(cents, currency = 'usd') {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: (currency || 'usd').toUpperCase() })
        .format((cents || 0) / 100);
}

/**
 * Sends the post-purchase receipt (pickup code + itemized order) on Postmark's transactional
 * stream, via a dashboard-managed template ("order-receipt") rather than inline HTML like
 * sendOpeningNotification above — the itemized line-item loop reads far more cleanly as
 * Handlebars' {{#each items}} than as string concatenation, and a template stays editable
 * without a deploy.
 *
 * Deliberately uses EMAIL_ORDERS, not EMAIL_INFO: Postmark's own guidance (and its dashboard's
 * broadcast-stream setup page) is to isolate a transactional sender's reputation from the
 * broadcast stream's — broadcast mail has inherently higher bounce/complaint rates, which would
 * otherwise drag down deliverability of a receipt the customer is actively expecting.
 *
 * Open/click tracking is disabled, matching Postmark's best-practice guidance for sensitive,
 * already-expected transactional mail (receipts, password resets).
 *
 * @param {{ tenantName: string, billingEmail: string, pickupCode: number, currency: string,
 *   items: { name: string, quantity: number, price: number }[], subtotal: number, tax: number,
 *   total: number, waitMinutes?: number|null }} args  waitMinutes: the wait estimate when the
 *   order was paid (QueueEstimate.js); the template shows it only when present
 */
export async function sendReceiptEmail({ tenantName, billingEmail, pickupCode, currency, items, subtotal, tax, total, waitMinutes = null }) {
    if (!process.env.EMAIL_ORDERS) {
        throw new Error('EMAIL_ORDERS is not set');
    }

    await getClient().sendEmailWithTemplate({
        From: process.env.EMAIL_ORDERS,
        To: billingEmail,
        TemplateAlias: 'order-receipt',
        TemplateModel: {
            tenant_name: tenantName,
            pickup_code: String(pickupCode),
            // A string or false: the template uses it as a section with {{.}} inside
            ready_estimate: formatWaitRange(waitMinutes) || false,
            items: (items || []).map((item) => ({
                name: item.name,
                quantity: item.quantity,
                price: formatCurrency(item.price, currency)
            })),
            subtotal: formatCurrency(subtotal, currency),
            tax: formatCurrency(tax, currency),
            total: formatCurrency(total, currency)
        },
        MessageStream: 'outbound',
        TrackOpens: false,
        TrackLinks: 'None'
    });
}

/**
 * Tells a customer their refund is on its way (selloutPizza/specs/008-admin-refunds). Same
 * transactional-stream/no-tracking choices as sendReceiptEmail. Template "order-refund"
 * (scripts/createRefundTemplate.js): lists the refunded items, or the owner's reason for a
 * custom amount.
 *
 * @param {{ tenantName: string, billingEmail: string, pickupCode: number, currency: string,
 *   amount: number, isFull: boolean, items: { name: string, quantity: number }[], reason: string }} args
 */
export async function sendRefundEmail({ tenantName, billingEmail, pickupCode, currency, amount, isFull, items, reason }) {
    if (!process.env.EMAIL_ORDERS) {
        throw new Error('EMAIL_ORDERS is not set');
    }

    await getClient().sendEmailWithTemplate({
        From: process.env.EMAIL_ORDERS,
        To: billingEmail,
        TemplateAlias: 'order-refund',
        TemplateModel: {
            tenant_name: tenantName,
            pickup_code: String(pickupCode ?? ''),
            amount: formatCurrency(amount, currency),
            is_full: !!isFull,
            items_heading: items?.length ? 'Refunded items' : '',
            items: (items || []).map((item) => ({ name: item.name, quantity: item.quantity })),
            reason: reason || ''
        },
        MessageStream: 'outbound',
        TrackOpens: false,
        TrackLinks: 'None'
    });
}

/**
 * The order-ready template's stage wording: "is in the oven" or "is ready". `ready_estimate`
 * is a string or false, used as a section with {{.}} inside it.
 */
export function orderStageWording(stage, waitMinutes = null) {
    if (stage === 'oven') {
        return {
            status: 'is in the oven',
            headline: 'is in the oven!',
            hint: 'Head over now so it\'s hot when you get here.',
            ready_estimate: formatWaitRange(waitMinutes) || false
        };
    }

    return { status: 'is ready', headline: 'is ready for pickup!', hint: 'Come grab it while it\'s hot.', ready_estimate: false };
}

/**
 * Sends the Kitchen Display System's completion notice — order number (pickup_code) plus where
 * to pick it up — when a kitchen ticket is marked 'completed' (CartController.
 * updateKitchenStatusHandler). Same transactional-stream/no-tracking choices as
 * sendReceiptEmail above, and a separate template ("order-ready") rather than reusing
 * "order-receipt": this fires at a different point in the order lifecycle (ticket completion,
 * not checkout) and needs the address fields the receipt template never had.
 *
 * The address block is conditional (`has_address`) rather than required: tenants had no
 * address on file before this feature (20261102120100_tenant_address.js) and may not have
 * filled it in yet — the email must still send, just without pretending to know where to
 * pick up, rather than failing the send entirely.
 *
 * Also the email fallback for the "in the oven" alert (selloutPizza/specs/010-sms-order-alerts,
 * kitchenAlerts.js), when the customer can't be texted: `stage` 'oven' swaps the wording and
 * adds the wait estimate. The wording is passed as plain variables rather than template
 * conditionals, for the Mustache scoping reason below.
 *
 * @param {{ stage?: 'oven'|'ready', tenantName: string, billingEmail: string, pickupCode: number,
 *   waitMinutes?: number|null,
 *   tenantAddress: { address_line1?: string, address_line2?: string, address_city?: string,
 *     address_state?: string, address_postal_code?: string, address_phone?: string } }} args
 */
export async function sendOrderReadyEmail({ stage = 'ready', tenantName, billingEmail, pickupCode, waitMinutes = null, tenantAddress = {} }) {
    if (!process.env.EMAIL_ORDERS) {
        throw new Error('EMAIL_ORDERS is not set');
    }

    const address = formatTenantAddress(tenantAddress);

    // Postmark templates render as true Mustache, not Handlebars: a boolean-truthy {{#section}}
    // does NOT fall back to the parent scope for inner variable lookups, so the address fields
    // must live on a nested object (`address`) rather than flat sibling keys — see
    // scripts/createOrderReadyTemplate.js for the matching template structure.
    await getClient().sendEmailWithTemplate({
        From: process.env.EMAIL_ORDERS,
        To: billingEmail,
        TemplateAlias: 'order-ready',
        TemplateModel: {
            tenant_name: tenantName,
            pickup_code: String(pickupCode),
            ...orderStageWording(stage, waitMinutes),
            address: address ? {
                line1: address.line1,
                line2: address.line2,
                city_state_zip: address.cityStateZip,
                phone: address.phone
            } : false
        },
        MessageStream: 'outbound',
        TrackOpens: false,
        TrackLinks: 'None'
    });
}
