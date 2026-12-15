// Provisions (or updates) the "order-refund" Postmark template used by
// NotificationService.js's sendRefundEmail() (selloutPizza/specs/008-admin-refunds). Run once
// per Postmark server, and again whenever the content below changes. Idempotent, matched by Alias.
//
// dotenv is loaded via `--require dotenv/config` (see package.json's create-refund-template
// script), not here — same reasoning as scripts/makeApiKey.js's own header comment.
//
// Model: tenant_name, pickup_code, amount (formatted), is_full (bool), items_heading ("Refunded
// items" or ""), items [{ quantity, name }] (empty for custom refunds), reason ("" when none).
// Postmark's {{#value}} section makes that value the current context, so lists and text are
// never wrapped in one: an empty heading, list or reason simply renders nothing.
import postmark from 'postmark';

const TEMPLATE_ALIAS = 'order-refund';

const PREHEADER = '{{amount}} is on its way back to your card from {{tenant_name}}.';

const HTML_BODY = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Refund</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f4f4;font-family:Helvetica,Arial,sans-serif;">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;">${PREHEADER}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
<tr><td align="center" style="padding:24px 16px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:8px;overflow:hidden;">
<tr><td style="padding:32px 32px 8px 32px;text-align:center;">
<p style="margin:0;font-size:14px;color:#666666;">A refund from</p>
<h1 style="margin:4px 0 0 0;font-size:22px;color:#111111;">{{tenant_name}}</h1>
</td></tr>
<tr><td style="padding:24px 32px;text-align:center;">
<p style="margin:0 0 8px 0;font-size:14px;color:#666666;text-transform:uppercase;letter-spacing:1px;">{{#is_full}}Full refund{{/is_full}}{{^is_full}}Partial refund{{/is_full}}</p>
<div style="display:inline-block;background-color:#0a2540;color:#ffffff;font-size:40px;font-weight:bold;padding:16px 32px;border-radius:8px;line-height:1;">{{amount}}</div>
<p style="margin:12px 0 0 0;font-size:14px;color:#666666;">For order {{pickup_code}}. It goes back to the card you paid with, usually within 5–10 business days.</p>
</td></tr>
<tr><td style="padding:8px 32px 24px 32px;">
<p style="margin:0 0 8px 0;font-size:14px;color:#666666;">{{items_heading}}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
{{#each items}}
<tr><td style="padding:10px 0;font-size:15px;color:#333333;border-bottom:1px solid #f4f4f4;">{{quantity}} &times; {{name}}</td></tr>
{{/each}}
</table>
<p style="margin:8px 0 0 0;font-size:15px;color:#333333;">{{reason}}</p>
</td></tr>
<tr><td style="padding:16px 32px 32px 32px;text-align:center;border-top:1px solid #eeeeee;">
<p style="margin:0;font-size:13px;color:#999999;">Questions about this refund? Just reply to this email.</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

const TEXT_BODY = `{{tenant_name}} — {{#is_full}}Full refund{{/is_full}}{{^is_full}}Partial refund{{/is_full}}

{{amount}} is on its way back to the card you paid with, usually within 5–10 business days.
Order: {{pickup_code}}

{{items_heading}}
{{#each items}}
- {{quantity}} x {{name}}
{{/each}}
{{reason}}

Questions about this refund? Just reply to this email.`;

const templateFields = {
    Name: 'Order Refund',
    Alias: TEMPLATE_ALIAS,
    Subject: 'Your refund from {{tenant_name}} for order {{pickup_code}}',
    HtmlBody: HTML_BODY,
    TextBody: TEXT_BODY,
    TemplateType: 'Standard'
};

async function main() {
    if (!process.env.POSTMARK_API_KEY) {
        console.error('POSTMARK_API_KEY is not set');
        process.exit(1);
    }

    const client = new postmark.ServerClient(process.env.POSTMARK_API_KEY);

    const exists = await client.getTemplate(TEMPLATE_ALIAS).catch((err) => {
        if (err.code === 1101) { // Postmark's "template does not exist" error code
            return null;
        }

        throw err;
    });

    if (exists) {
        await client.editTemplate(TEMPLATE_ALIAS, templateFields);
        console.log(`Updated existing "${TEMPLATE_ALIAS}" template (TemplateId ${exists.TemplateId}).`);
    }
    else {
        const created = await client.createTemplate(templateFields);
        console.log(`Created "${TEMPLATE_ALIAS}" template (TemplateId ${created.TemplateId}).`);
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
