// Product pictures (selloutPizza/specs/006-product-images). `image` already existed as a
// hand-set URL. It now holds the 1200×900 card variant's public URL, and `image_thumb` the
// 160×160 cart thumbnail. Both are written only by PUT/DELETE /product/image. `image_alt` is
// optional owner alt text (clients fall back to the title).
//
// products is already tenant-scoped under RLS with a table-level grant to the app role
// (20251106123100_multi_tenant_foundation.js), which covers new columns, so no policy change.

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function up(knex) {
    await knex.schema.alterTable('products', (t) => {
        // Storage URLs carry a tenant uuid, a product uuid and a random name, close to 255
        t.text('image').nullable().alter();
        t.text('image_thumb').nullable();
        t.string('image_alt', 255).nullable();
    });
}

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
export async function down(knex) {
    await knex.schema.alterTable('products', (t) => {
        t.dropColumn('image_alt');
        t.dropColumn('image_thumb');
        t.string('image', 255).nullable().alter();
    });
}
