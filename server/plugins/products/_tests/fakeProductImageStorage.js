// In-memory stand-in for ProductImageStorage, so image tests never touch Supabase.
// `failUpload` / `failRemove` simulate Storage outages.
export function makeFakeProductImageStorage() {
    const objects = new Map();

    return {
        objects,
        failUpload: false,
        failRemove: false,

        async upload(path, buffer, contentType) {
            if(this.failUpload) {
                throw new Error('fake upload failure');
            }
            objects.set(path, { buffer, contentType });
        },

        publicUrl(path) {
            return `https://storage.test/product-images/${path}`;
        },

        async listFolder(prefix) {
            const folder = prefix.endsWith('/') ? prefix : `${prefix}/`;

            return [...objects.keys()].filter((path) => path.startsWith(folder));
        },

        async removePaths(paths) {
            if(this.failRemove) {
                throw new Error('fake remove failure');
            }
            paths.forEach((path) => objects.delete(path));
        }
    };
}
