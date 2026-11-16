// Product pictures live in one public Supabase Storage bucket, under {tenant_id}/{product_id}/.
// Only this server writes to it, with the service-role key. Neither SPA ever gets write access
// (specs/006-product-images research #2). Create the bucket with `npm run ensure:image-bucket`.
export const PRODUCT_IMAGE_BUCKET = 'product-images';

let _client = null;

// Lazy (including the import, whose tslib helpers would otherwise leak globals into every lab
// run), so a missing key only breaks image uploads, not server start-up
async function bucket() {
    if(!_client) {
        const { createClient } = await import('@supabase/supabase-js');
        const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;

        if(!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
            throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set to store product images');
        }

        _client = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
    }

    return _client.storage.from(PRODUCT_IMAGE_BUCKET);
}

async function unwrap(promise) {
    const { data, error } = await promise;

    if(error) {
        throw error;
    }

    return data;
}

const supabaseStorage = {
    async upload(path, buffer, contentType) {
        // Every upload gets a fresh random name, so a long cache lifetime is safe
        await unwrap((await bucket()).upload(path, buffer, { contentType, upsert: false, cacheControl: '31536000' }));
    },

    async publicUrl(path) {
        return (await bucket()).getPublicUrl(path).data.publicUrl;
    },

    // Paths of the objects directly inside a folder prefix like "tenant/product/"
    async listFolder(prefix) {
        const folder = prefix.replace(/\/$/, '');
        const items = await unwrap((await bucket()).list(folder, { limit: 100 }));

        return items.filter((item) => item.id).map((item) => `${folder}/${item.name}`);
    },

    async removePaths(paths) {
        if(paths.length) {
            await unwrap((await bucket()).remove(paths));
        }
    }
};

let _storage = supabaseStorage;

export function getProductImageStorage() {
    return _storage;
}

// Tests swap in an in-memory fake (plugins/products/_tests/fakeProductImageStorage.js).
// Passing nothing restores the real one.
export function setProductImageStorage(impl) {
    _storage = impl || supabaseStorage;
}
