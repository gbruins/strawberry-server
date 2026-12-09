// Creates the public Supabase Storage bucket that product pictures live in (specs/006-product-images).
// Idempotent: safe to run on every deploy. Needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.
// Run: npm run ensure:image-bucket
import { createClient } from '@supabase/supabase-js';
import { PRODUCT_IMAGE_BUCKET } from '../server/plugins/products/ProductImageStorage.js';

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;

if(!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must both be set');
    process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

const { data: existing } = await supabase.storage.getBucket(PRODUCT_IMAGE_BUCKET);

if(existing) {
    console.log(`Bucket "${PRODUCT_IMAGE_BUCKET}" already exists (public: ${existing.public})`);
    if(!existing.public) {
        console.error('It must be public: product pictures are served straight from its public URLs');
        process.exit(1);
    }
    process.exit(0);
}

// The server only ever writes the WebP variants it makes itself
const { error } = await supabase.storage.createBucket(PRODUCT_IMAGE_BUCKET, {
    public: true,
    fileSizeLimit: '10MB',
    allowedMimeTypes: ['image/webp']
});

if(error) {
    console.error(`Could not create bucket "${PRODUCT_IMAGE_BUCKET}":`, error.message);
    process.exit(1);
}

console.log(`Created public bucket "${PRODUCT_IMAGE_BUCKET}"`);
