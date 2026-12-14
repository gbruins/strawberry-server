// Refund amount rules (selloutPizza/specs/008-admin-refunds, research R3, data-model.md "Amount
// rules"). Pure functions on integer cents, so every rule is unit-tested without a database.
// The service applies them under the cart's row lock and always caps by what is still refundable.

/** The unit price an item was charged at: recorded at checkout, else the snapshot (older orders). */
export function unitAmount(item) {
    if (Number.isInteger(item.charged_unit_amount)) {
        return item.charged_unit_amount;
    }

    const snapshot = Number(item.product?.base_price);
    return Number.isFinite(snapshot) ? snapshot : 0;
}

/**
 * A by-item refund: `lines` are [{ unit, qty }]. Tax is the lines' proportional share of the
 * order's tax. When the selection covers every remaining refundable unit, the refund is exactly
 * what is left (`refundable`), so refunding item by item adds up to what was paid, to the cent.
 *
 * @returns {{ preTax: number, tax: number, amount: number }}
 */
export function itemsAmount({ lines, salesTax, paidSubtotal, refundable, coversAllRemaining }) {
    const preTax = lines.reduce((sum, line) => sum + line.unit * line.qty, 0);

    if (coversAllRemaining) {
        const amount = Math.max(0, refundable);
        return { preTax: Math.min(preTax, amount), tax: Math.max(0, amount - preTax), amount };
    }

    const tax = paidSubtotal > 0 ? Math.round((preTax * salesTax) / paidSubtotal) : 0;
    return { preTax, tax, amount: preTax + tax };
}

/**
 * A custom-amount refund: the owner's amount, with its proportional share of the order's tax so
 * reports can split it into pre-tax and tax.
 *
 * @returns {{ preTax: number, tax: number, amount: number }}
 */
export function customAmount({ amount, salesTax, paidTotal }) {
    const tax = paidTotal > 0 ? Math.min(amount, Math.round((amount * salesTax) / paidTotal)) : 0;
    return { preTax: amount - tax, tax, amount };
}

/**
 * Splits a refund's pre-tax and tax across its lines (each line's pre-tax is unit × qty; tax is
 * proportional), so the per-line figures sum exactly to the totals. Any rounding remainder goes
 * to the last line.
 *
 * @param {{ unit: number, qty: number }[]} lines
 * @returns {{ amount: number, tax: number }[]} per-line pre-tax amount and tax
 */
export function splitAcrossLines(lines, { preTax, tax }) {
    const gross = lines.reduce((sum, line) => sum + line.unit * line.qty, 0);
    let amountLeft = preTax;
    let taxLeft = tax;

    return lines.map((line, i) => {
        if (i === lines.length - 1) {
            return { amount: amountLeft, tax: taxLeft };
        }

        const share = gross > 0 ? (line.unit * line.qty) / gross : 0;
        const amount = Math.round(preTax * share);
        const lineTax = Math.round(tax * share);
        amountLeft -= amount;
        taxLeft -= lineTax;
        return { amount, tax: lineTax };
    });
}
