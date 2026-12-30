import Stripe from 'stripe';

// Shown by the pay button: the consent for order-status texts. The phone is the one Stripe
// collects above. The same wording is in
// the Twilio sender registration, so change both together.
export const SMS_CONSENT_TEXT = {
    submit: {
        message: 'We\'ll text order updates to the phone number you enter. Msg & data rates may apply. Reply STOP to opt out.'
    }
};

// Hides Stripe's "Pay with Link" button, which most customers don't recognize, so the card form
// comes first. Apple Pay and Google Pay are not affected.
const WALLET_OPTIONS = { link: { display: 'never' } };

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

/*****************
* STRIPE PRODUCTS
******************/

/**
 * Creates a new Product in Stripe
 *
 * @param {Object} config
 * @returns {Promise<Object>} The created Stripe Product object
 *
 * DOCS: https://docs.stripe.com/api/products/create?lang=node
 */
async function createProduct(config) {
    if (!config.name) {
        throw new Error('Product name is required');
    }

    try {
        const product = await stripe.products.create(config);
        return product;
    }
    catch (error) {
        global.logger.error('Error creating Stripe product:', error);
        throw error; // Re-throw for handling upstream
    }
}


/**
 * Updates an existing Product in Stripe
 *
 * @param {*} stripeProductId
 * @param {*} updateData
 * @returns {Promise<Object>} The updated Stripe Product object
 *
 * DOCS: https://docs.stripe.com/api/products/update
 */
async function updateProduct(stripeProductId, updateData) {
    try {
        const product = await stripe.products.update(stripeProductId, updateData);
        return product;
    }
    catch (error) {
        global.logger.error('Error updating Stripe product:', error);
        throw error;
    }
}


/*****************
* STRIPE PRICES
******************/

/**
 * Creates a new Price for an existing Product in Stripe
 * @param {Object} config
 * @returns {Promise<Object>} The created Stripe Price object
 *
 * DOCS: https://docs.stripe.com/api/prices/create?lang=node
 *
 * Note that the "product" config is required (the ID of the existing Stripe Product
 * that this Price is for)
 * https://docs.stripe.com/api/prices/create?lang=node#create_price-product
 */
async function createPrice(config = {}) {
    try {
        const price = await stripe.prices.create({
            currency: 'usd', // https://docs.stripe.com/api/prices/create?lang=node#create_price-currency
            tax_behavior: 'exclusive',  // https://docs.stripe.com/api/prices/create?lang=node#create_price-tax_behavior
            ...config
        });

        return price;
    }
    catch (error) {
        global.logger.error('Error creating Stripe price:', error);
        throw error;
    }
}


/**
 * Updates an existing Price in Stripe
 *
 * @param {string} stripePriceId - The ID of the Price to update
 * @param {Object} updateData - The fields to update
 * @returns {Promise<Object>} The updated Stripe Price object
 *
 * DOCS: https://docs.stripe.com/api/prices/update?lang=node
 *
 * NOTES:
 * The "unit_amount" and "currency" fields cannot be updated once a Price is created.
 */
async function updatePrice(stripePriceId, updateData) {
    try {
        const price = await stripe.prices.update(stripePriceId, updateData);
        return price;
    }
    catch (error) {
        global.logger.error('Error updating Stripe price:', error);
        throw error;
    }
}


/**
 * Finds Prices matching a specific unit_amount (in cents)
 * Note: Stripe does not support server-side filtering by amount, so we fetch and filter client-side.
 *
 * @param {Object} options
 * @param {number} options.unitAmount - Required: The exact amount in cents (e.g., 2999 for $29.99)
 * @param {string} [options.currency='usd'] - Optional: Filter by currency first (recommended for performance)
 * @param {string} [options.productId] - Optional: Filter by specific product ID
 * @param {boolean} [options.active=true] - Optional: Only active prices
 * @param {number} [options.limit=100] - Optional: Max prices to fetch (Stripe default is 10, max 100 per page)
 * @returns {Promise<Array<Object>>} Array of matching Stripe Price objects
 */
async function findPricesByAmount({
    unitAmount, // in cents
    currency = 'usd',
    productId = null,
    active = true,
    limit = 100,
}) {
    if (unitAmount && typeof unitAmount !== 'number') {
        throw new Error('unitAmount (in cents) is required and must be a number');
    }

    try {
        // Fetch prices with available server-side filters
        const params = {
            limit,
            active,
            currency,
            ...(productId && { product: productId }),
        };

        const stripePrices = await stripe.prices.list(params)

        // Use auto-pagination to handle >100 prices if needed
        const matchingPrices = [];

        // If filtering by unitAmount
        if (unitAmount) {
            for (const price of stripePrices.data) {
                if (price.unit_amount === unitAmount) {
                    matchingPrices.push(price);
                }
            }
        }
        else {
            // If no unitAmount filter, return all fetched prices
            matchingPrices.push(...stripePrices.data);
        }

        return matchingPrices;
    }
    catch (error) {
        global.logger.error('Error finding prices by amount:', error);
        throw error;
    }
}



/*****************
* STRIPE TAX CODES
******************/

/**
* Retrieves all Tax Codes from Stripe
*
* @param {Object} params - Optional parameters for listing tax codes
* @returns {Promise<Array<Object>>} Array of Stripe Tax Code objects
*
* DOCS: https://docs.stripe.com/api/tax_codes?lang=node
* ALL TAX CODES AVAILABLE FROM STRIPE: https://docs.stripe.com/tax/tax-codes
*/
async function getTaxCodes(params) {
    const taxCodes = await stripe.taxCodes.list({
        limit: 100, // https://docs.stripe.com/api/tax_codes/list?lang=node#list_tax_codes-limit
        ...params
    });

    return taxCodes?.data;
}


/**
 * Retrieves a single Tax Code by ID from Stripe
 *
 * @param {string} taxCodeId - The ID of the tax code to retrieve
 * @returns {Promise<Object>} The Stripe Tax Code object
 *
 * DOCS: https://docs.stripe.com/api/tax_codes/retrieve?lang=node
 */
async function getTaxCode(taxCodeId) {
    const taxCode = await stripe.taxCodes.retrieve(taxCodeId);
    return taxCode;
}


/*****************
* MISC STRIPE FUNCTIONS
******************/

/**
 * Creates a Checkout Session for one-time or subscription payments
 * @param {Object} sessionData
 * @param {string[]} sessionData.lineItems - Array of { price: priceId, quantity: number }
 * @param {string} sessionData.mode - 'payment' (one-time) or 'subscription'
 * @param {string} sessionData.successUrl - URL to redirect after success
 * @param {string} sessionData.cancelUrl - URL to redirect after cancel
 * @param {string} [sessionData.customerId] - Existing customer ID (optional)
 * @param {Object} [sessionData.metadata] - Optional metadata
 * @returns {Promise<Object>} The created Checkout Session object
 */
async function createCheckoutSession({
    lineItems,
    mode = 'payment',
    successUrl,
    cancelUrl,
    customerId = null,
    metadata = {},
    clientReferenceId = null,
    automaticTax = false,
}) {
    if (!lineItems || lineItems.length === 0 || !successUrl || !cancelUrl) {
        throw new Error('lineItems, successUrl, and cancelUrl are required');
    }

    try {
        const session = await stripe.checkout.sessions.create({
            // Cards only. This also means a completed session is always paid, so the
            // webhook doesn't need to handle delayed-payment events.
            payment_method_types: ['card'],
            wallet_options: WALLET_OPTIONS,
            line_items: lineItems,
            mode,
            success_url: successUrl,
            cancel_url: cancelUrl,
            customer: customerId || undefined,
            metadata,
            // Stripe's minimum is 30 minutes; a short window keeps the cart lock brief
            expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
            billing_address_collection: 'required',
            phone_number_collection: { enabled: true },
            custom_text: SMS_CONSENT_TEXT,
            ...(clientReferenceId ? { client_reference_id: clientReferenceId } : {}),
            ...(automaticTax ? { automatic_tax: { enabled: true } } : {}),
        });

        return session;
    }
    catch (error) {
        global.logger.error('Error creating Checkout Session:', error);
        throw error;
    }
}


/**
 * Creates a Checkout Session for Stripe's Embedded Checkout (research.md-equivalent decision:
 * the payment form renders in an iframe on our own page instead of redirecting to a
 * Stripe-hosted page). Otherwise identical to createCheckoutSession() — same stock/cart-lock
 * semantics apply, since this is still a Checkout Session object under the hood; only how the
 * customer reaches the payment form differs.
 *
 * Embedded mode has a single `returnUrl` instead of separate success/cancel URLs: the customer
 * never leaves our page to begin with, so there's no separate hosted page to "cancel" from —
 * abandoning payment happens via the existing in-app "Cancel payment" action instead.
 *
 * @param {string} sessionData.returnUrl - Where Stripe redirects after a completed payment;
 *   include the literal `{CHECKOUT_SESSION_ID}` placeholder for Stripe to fill in.
 */
async function createEmbeddedCheckoutSession({
    lineItems,
    mode = 'payment',
    returnUrl,
    customerId = null,
    metadata = {},
    clientReferenceId = null,
    automaticTax = false,
}) {
    if (!lineItems || lineItems.length === 0 || !returnUrl) {
        throw new Error('lineItems and returnUrl are required');
    }

    try {
        const session = await stripe.checkout.sessions.create({
            // Not 'embedded_page' — that newer value needs an API version this account isn't
            // pinned to yet (confirmed empirically: 'embedded_page' was rejected live with
            // "you must upgrade to Stripe API version 2026-03-25.dahlia"). 'embedded' is what
            // this account's actual pinned version accepts.
            ui_mode: 'embedded',
            payment_method_types: ['card'],
            wallet_options: WALLET_OPTIONS,
            line_items: lineItems,
            mode,
            return_url: returnUrl,
            customer: customerId || undefined,
            metadata,
            expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
            billing_address_collection: 'required',
            phone_number_collection: { enabled: true },
            custom_text: SMS_CONSENT_TEXT,
            ...(clientReferenceId ? { client_reference_id: clientReferenceId } : {}),
            ...(automaticTax ? { automatic_tax: { enabled: true } } : {}),
        });

        return session;
    }
    catch (error) {
        global.logger.error('Error creating embedded Checkout Session:', error);
        throw error;
    }
}


async function retrieveCheckoutSession(sessionId) {
    return stripe.checkout.sessions.retrieve(sessionId);
}


/**
 * Expires an open Checkout Session. Already completed or expired sessions are ignored.
 */
async function expireCheckoutSession(sessionId) {
    try {
        await stripe.checkout.sessions.expire(sessionId);
    }
    catch (error) {
        // Expected when the session is already complete or expired
        global.logger.warn('Could not expire Checkout Session:', error.message);
    }
}


/**
 * Creates a Payment Intent for custom payment flows
 * @param {Object} intentData
 * @param {number} intentData.amount - Amount in cents
 * @param {string} intentData.currency - e.g., 'usd'
 * @param {string} [intentData.customerId] - Optional customer ID
 * @param {Object} [intentData.metadata] - Optional metadata
 * @returns {Promise<Object>} The created Payment Intent object
 */
async function createPaymentIntent({
    amount,
    currency = 'usd',
    customerId = null,
    metadata = {},
}) {
    if (!amount) {
        throw new Error('amount is required');
    }

    try {
        const paymentIntent = await stripe.paymentIntents.create({
            amount,
            currency,
            customer: customerId,
            metadata,
        });

        return paymentIntent;
    }
    catch (error) {
        global.logger.error('Error creating Payment Intent:', error);
        throw error;
    }
}


/**
 * Verifies a Stripe webhook event
 * @param {string} payload - Raw request body
 * @param {string} signature - Stripe-Signature header
 * @returns {Object} Verified Stripe Event object
 */
function verifyWebhookEvent(payload, signature) {
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

    if (!webhookSecret) {
        throw new Error('STRIPE_WEBHOOK_SECRET is not set');
    }

    try {
        const event = stripe.webhooks.constructEvent(payload, signature, webhookSecret);
        return event;
    }
    catch (error) {
        global.logger.error('Webhook signature verification failed:', error);
        throw error;
    }
}


export default {
    stripe,
    createProduct,
    updateProduct,
    createPrice,
    updatePrice,
    createCheckoutSession,
    createEmbeddedCheckoutSession,
    expireCheckoutSession,
    retrieveCheckoutSession,
    createPaymentIntent,
    findPricesByAmount,
    getTaxCodes,
    getTaxCode,
    verifyWebhookEvent,
};
