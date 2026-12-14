import { expect } from '@hapi/code';
import Lab from '@hapi/lab';
import { customAmount, itemsAmount, splitAcrossLines, unitAmount } from '../refundAmounts.js';

export const lab = Lab.script();
const { describe, it } = lab;

// specs/008-admin-refunds research R3: every amount is whole cents, and refunding an order item
// by item must return exactly what was paid, never a cent more or less (SC-002).

// mulberry32, so the "random orders" are the same on every run
function random(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

describe('Refund amounts', () => {
    it('prices an item at what was charged, falling back to the snapshot for older orders', () => {
        expect(unitAmount({ charged_unit_amount: 1700, product: { base_price: 1500 } })).to.equal(1700);
        expect(unitAmount({ charged_unit_amount: null, product: { base_price: 1500 } })).to.equal(1500);
        expect(unitAmount({ product: {} })).to.equal(0);
    });

    it('refunds one pizza of two plus a drink with its share of 9% tax', () => {
        // Order: 2 × $20 pizza + 1 × $3 drink = $43.00 pre-tax, $3.87 tax, $46.87 paid
        const result = itemsAmount({ lines: [{ unit: 2000, qty: 1 }], salesTax: 387, paidSubtotal: 4300, refundable: 4687, coversAllRemaining: false });

        expect(result).to.equal({ preTax: 2000, tax: 180, amount: 2180 });   // 387 × 2000/4300 = 180.0
    });

    it('returns exactly what is left when the selection covers every remaining unit', () => {
        const result = itemsAmount({ lines: [{ unit: 2000, qty: 1 }, { unit: 300, qty: 1 }], salesTax: 387, paidSubtotal: 4300, refundable: 2507, coversAllRemaining: true });

        expect(result).to.equal({ preTax: 2300, tax: 207, amount: 2507 });
    });

    it('adds up to exactly what was paid when 50 random orders are refunded unit by unit', () => {
        const rand = random(42);

        for (let order = 0; order < 50; order++) {
            const lines = Array.from({ length: 1 + Math.floor(rand() * 4) }, () => ({ unit: 199 + Math.floor(rand() * 2500), qty: 1 + Math.floor(rand() * 4) }));
            const paidSubtotal = lines.reduce((sum, l) => sum + l.unit * l.qty, 0);
            const salesTax = Math.round(paidSubtotal * (0.05 + rand() * 0.05));
            const paidTotal = paidSubtotal + salesTax;

            const units = lines.flatMap((l) => Array.from({ length: l.qty }, () => l.unit));
            let refunded = 0;

            units.forEach((unit, i) => {
                const last = i === units.length - 1;
                const { amount } = itemsAmount({ lines: [{ unit, qty: 1 }], salesTax, paidSubtotal, refundable: paidTotal - refunded, coversAllRemaining: last });
                refunded += amount;
                expect(refunded).to.be.at.most(paidTotal);
            });

            expect(refunded).to.equal(paidTotal);
        }
    });

    it('splits a custom amount into pre-tax and tax in proportion to the order', () => {
        // $5.00 back on a $46.87 order with $3.87 tax
        expect(customAmount({ amount: 500, salesTax: 387, paidTotal: 4687 })).to.equal({ preTax: 459, tax: 41, amount: 500 });
    });

    it('handles orders with no tax', () => {
        expect(itemsAmount({ lines: [{ unit: 2000, qty: 1 }], salesTax: 0, paidSubtotal: 4300, refundable: 4300, coversAllRemaining: false }))
            .to.equal({ preTax: 2000, tax: 0, amount: 2000 });
        expect(customAmount({ amount: 500, salesTax: 0, paidTotal: 4300 })).to.equal({ preTax: 500, tax: 0, amount: 500 });
    });

    it('splits a refund across its lines so the parts add up exactly', () => {
        const lines = [{ unit: 1999, qty: 1 }, { unit: 333, qty: 3 }, { unit: 2001, qty: 2 }];
        const parts = splitAcrossLines(lines, { preTax: 7000, tax: 631 });

        expect(parts.reduce((sum, p) => sum + p.amount, 0)).to.equal(7000);
        expect(parts.reduce((sum, p) => sum + p.tax, 0)).to.equal(631);
        parts.forEach((p) => {
            expect(p.amount).to.be.at.least(0);
            expect(p.tax).to.be.at.least(0);
        });
    });
});
