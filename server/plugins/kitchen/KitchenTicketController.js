import Boom from '@hapi/boom';

const HOUR = 60 * 60 * 1000;

// How long after a service ends its completed tickets stay on the board, for clean-up
export const COMPLETED_GRACE_MS = 12 * HOUR;


/**
 * The service whose completed tickets the board shows: the latest one that has started,
 * as long as it ended no more than COMPLETED_GRACE_MS ago. Null when there is none.
 */
export function currentBoardServiceQuery(trx, now) {
    return trx('service')
        .select('id')
        .where('start_at', '<=', now)
        .where('end_at', '>', new Date(now.getTime() - COMPLETED_GRACE_MS))
        .orderBy('start_at', 'desc')
        .first();
}


export function customerName(firstName, lastName) {
    return [firstName, lastName].map((part) => (part || '').trim()).filter(Boolean).join(' ') || null;
}


export default class KitchenTicketController {

    /**
     * GET /kitchen/tickets — deliberately a new, narrow query rather than a widened `/carts`
     * search: a shared kitchen tablet sees only what the kitchen needs. That now includes the
     * customer's name and phone, so staff can call someone who is late to pick up; billing
     * address, email and Stripe fields stay out. Tenant scoping comes from RLS
     * (request.app.trx's GUC), same as every other tenant-scoped query — no explicit tenant_id
     * filter needed here.
     *
     * Queued and in-progress tickets are always listed, whatever service they belong to, so
     * nothing still being made can be hidden. Completed tickets are only those of the current
     * service (currentBoardServiceQuery), so the column doesn't fill up with past nights.
     *
     * Items come from the separate `cart_items` table, mapped the same way
     * CheckoutService.js's receipt-email payload does (`item.product?.title`, `item.qty`) —
     * `product` is a JSONB snapshot column on cart_items, not a join to `products`.
     */
    async listHandler(request, h) {
        try {
            const trx = request.app.trx;
            const currentService = await currentBoardServiceQuery(trx, new Date());

            const rows = await trx('carts')
                .select(
                    'id', 'pickup_code', 'kitchen_status', 'kitchen_status_updated_at', 'customer_note',
                    'billing_firstName', 'billing_lastName', 'billing_phone'
                )
                .whereNotNull('kitchen_status')
                .whereNull('deleted_at')
                // A fully refunded order is not made (specs/008-admin-refunds)
                .where((q) => q.whereNull('refund_state').orWhere('refund_state', '<>', 'full'))
                .where((q) => {
                    q.where('kitchen_status', '<>', 'completed');

                    if (currentService) {
                        q.orWhere('service_id', currentService.id);
                    }
                })
                .orderBy('kitchen_status_updated_at', 'asc');

            const tickets = rows.map(({ billing_firstName, billing_lastName, billing_phone, ...ticket }) => ({
                ...ticket,
                customer_name: customerName(billing_firstName, billing_lastName),
                customer_phone: billing_phone?.trim() || null
            }));

            const cartIds = tickets.map((ticket) => ticket.id);

            const items = cartIds.length
                ? await trx('cart_items')
                    .select('cart_id', 'product', 'qty')
                    .whereIn('cart_id', cartIds)
                    .whereNull('deleted_at')
                : [];

            const itemsByCartId = new Map();

            items.forEach((item) => {
                const list = itemsByCartId.get(item.cart_id) || [];
                list.push({ name: item.product?.title || 'Item', quantity: item.qty });
                itemsByCartId.set(item.cart_id, list);
            });

            tickets.forEach((ticket) => {
                ticket.items = itemsByCartId.get(ticket.id) || [];
            });

            return h.apiSuccess(tickets);
        }
        catch (err) {
            global.logger.error(err);
            throw Boom.badRequest(err.message);
        }
    }

}
