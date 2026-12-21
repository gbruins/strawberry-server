import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import { displayHost, formatTenantAddress } from '../NotificationService.js';

export const lab = Lab.script();
const { describe, it } = lab;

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

describe('displayHost', () => {

    it('shows the bare domain, and passes through anything that isn\'t a URL', () => {
        expect(displayHost('https://www.selloutpizza.com')).to.equal('selloutpizza.com');
        expect(displayHost('not a url')).to.equal('not a url');
    });
});
