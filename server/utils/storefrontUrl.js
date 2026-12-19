/**
 * The customer storefront's base URL (STOREFRONT_URL), without a trailing slash. Used for
 * Stripe Checkout return URLs and for the links in subscriber emails.
 */
export function getStorefrontUrl() {
    const url = process.env.STOREFRONT_URL;

    if (!url) {
        throw new Error('STOREFRONT_URL is not set');
    }

    return url.replace(/\/+$/, '');
}
