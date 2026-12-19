import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import { buildOpeningEmail, formatTenantAddress } from '../NotificationService.js';

export const lab = Lab.script();
const { describe, it } = lab;

const service = {
    start_at: '2026-12-19T23:00:00Z',
    end_at: '2026-12-20T02:00:00Z',
    notes: null
};

const tenant = {
    name: 'Sellout Pizza',
    timezone: 'America/Chicago'
};

const storefrontUrl = 'https://www.selloutpizza.com';

describe('buildOpeningEmail', () => {

    it('links to the storefront, showing the bare domain', () => {
        const { htmlBody, textBody } = buildOpeningEmail({ service, tenant, storefrontUrl });

        expect(htmlBody).to.include('href="https://www.selloutpizza.com"');
        expect(htmlBody).to.include('See the menu and place your order at <a');
        expect(htmlBody).to.include('>selloutpizza.com</a>');
        expect(textBody).to.include('See the menu and place your order at selloutpizza.com');
        expect(textBody).to.include('https://www.selloutpizza.com');
    });

    it('has no "Order now" button, since ordering may not be open yet', () => {
        const { htmlBody } = buildOpeningEmail({ service, tenant, storefrontUrl });

        expect(htmlBody).to.not.include('Order now');
    });

    it('keeps the window in the subject and asks people to order early', () => {
        const { subject, htmlBody, textBody } = buildOpeningEmail({ service, tenant, storefrontUrl });

        expect(subject).to.equal('Sellout Pizza is open Saturday, December 19 at 5:00 PM CST – 8:00 PM CST');
        expect(htmlBody).to.include('order early before we sell out');
        expect(textBody).to.include('order early before we sell out');
    });

    it('shows the pickup address when one is on file', () => {
        const withAddress = {
            ...tenant,
            address_line1: '123 Main St',
            address_line2: 'Suite 4',
            address_city: 'Springfield',
            address_state: 'IL',
            address_postal_code: '62701',
            address_phone: '555-0100'
        };

        const { htmlBody, textBody } = buildOpeningEmail({ service, tenant: withAddress, storefrontUrl });

        expect(htmlBody).to.include('Pickup at:');
        expect(htmlBody).to.include('123 Main St<br>Suite 4<br>Springfield, IL 62701<br>555-0100');
        expect(textBody).to.include('Pickup at:\n123 Main St\nSuite 4\nSpringfield, IL 62701\n555-0100');
    });

    it('leaves the address out when none is on file', () => {
        const { htmlBody, textBody } = buildOpeningEmail({ service, tenant, storefrontUrl });

        expect(htmlBody).to.not.include('Pickup at');
        expect(textBody).to.not.include('Pickup at');
    });

    it('escapes notes and the tenant name in the HTML', () => {
        const { htmlBody, textBody } = buildOpeningEmail({
            service: { ...service, notes: '<script>alert(1)</script> & more' },
            tenant: { ...tenant, name: 'Tom & Jerry\'s' },
            storefrontUrl
        });

        expect(htmlBody).to.not.include('<script>');
        expect(htmlBody).to.include('&lt;script&gt;alert(1)&lt;/script&gt; &amp; more');
        expect(htmlBody).to.include('Tom &amp; Jerry&#39;s is open:');
        expect(textBody).to.include('<script>alert(1)</script> & more');
    });

    it('shows only the start when the service has no end time', () => {
        const { subject } = buildOpeningEmail({ service: { ...service, end_at: null }, tenant, storefrontUrl });

        expect(subject).to.equal('Sellout Pizza is open Saturday, December 19 at 5:00 PM CST');
    });
});

describe('formatTenantAddress', () => {

    it('returns null with no street and no city/state/zip', () => {
        expect(formatTenantAddress({ address_phone: '555-0100' })).to.be.null();
        expect(formatTenantAddress()).to.be.null();
    });

    it('builds the city line from whichever parts exist', () => {
        expect(formatTenantAddress({ address_city: 'Springfield', address_postal_code: '62701' }).cityStateZip)
            .to.equal('Springfield 62701');
    });
});
