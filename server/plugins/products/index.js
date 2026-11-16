import Joi from 'joi';
import ProductController from './ProductController.js';
import {
    getGenericConfig_SEARCH,
    getGenericConfig_GET
} from '../../utils/routeUtils.js';
import { publishedOnlyForStore, publishedByIdForStore } from './storeVisibility.js';
import { MAX_IMAGE_BYTES, runQueuedCleanup } from './ProductImageService.js';

// Hapi rejects an oversized upload before the handler runs, so give it the contract's code here
function tagTooLarge(request, h) {
    const response = request.response;

    if(response.isBoom && response.output.statusCode === 413) {
        response.output.payload.data = { code: 'image_too_large' };
    }

    return h.continue;
}

export const productPlugin = {
    name: 'productPlugin',
    version: '1.0.0',
    register: async function (server, options) {
        const Ctrl = new ProductController();

        // Deletes replaced or removed picture files after the response, once the row change has committed
        server.ext('onPostResponse', runQueuedCleanup);

        server.route([
            getGenericConfig_SEARCH(Ctrl, {
                path: '/products',
                options: {
                    description: 'Gets a list of products',
                    auth: {
                        strategies: ['apiKey', 'adminBearer']
                    },
                    pre: [{ method: publishedOnlyForStore }]
                },
            }),

            getGenericConfig_GET(Ctrl, {
                path: '/product',
                options: {
                    description: 'Gets a product by ID',
                    auth: {
                        strategies: ['apiKey', 'adminBearer']
                    },
                    pre: [{ method: publishedByIdForStore }]
                }
            }),

            {
                method: 'POST',
                path: '/product',
                options: {
                    description: 'Adds a new product',
                    validate: {
                        payload: Joi.object({
                            ...Ctrl.service.getValidationSchemaForAdd()
                        })
                    },
                    handler: (request, h) => {
                        return Ctrl.createHandler(request, h);
                    }
                }
            },

            {
                method: 'PUT',
                path: '/product',
                options: {
                    description: 'Updates a product',
                    validate: {
                        payload: Joi.object({
                            ...Ctrl.service.getValidationSchemaForUpdate()
                        })
                    },
                    handler: (request, h) => {
                        return Ctrl.updateHandler(request, h);
                    }
                }
            },

            // specs/006-product-images contracts/product-image-api.md. Admin auth only (the
            // default strategy): the storefront key can never change pictures.
            {
                method: 'PUT',
                path: '/product/image',
                options: {
                    description: 'Uploads or replaces a product picture',
                    validate: {
                        query: Joi.object({
                            ...Ctrl.service.getValidationSchemaForId()
                        })
                    },
                    payload: {
                        output: 'data',
                        parse: true,
                        multipart: { output: 'data' },
                        // The file plus multipart overhead
                        maxBytes: MAX_IMAGE_BYTES + 64 * 1024
                    },
                    plugins: {
                        'hapi-rate-limit': { pathLimit: false, userPathLimit: 30 }
                    },
                    ext: {
                        onPreResponse: { method: tagTooLarge }
                    },
                    handler: (request, h) => {
                        return Ctrl.uploadImageHandler(request, h);
                    }
                }
            },

            {
                method: 'DELETE',
                path: '/product/image',
                options: {
                    description: 'Removes a product picture',
                    validate: {
                        query: Joi.object({
                            ...Ctrl.service.getValidationSchemaForId()
                        })
                    },
                    handler: (request, h) => {
                        return Ctrl.removeImageHandler(request, h);
                    }
                }
            },

            {
                method: 'DELETE',
                path: '/product',
                options: {
                    description: 'Deletes a product',
                    validate: {
                        query: Joi.object({
                            ...Ctrl.service.getValidationSchemaForId()
                        })
                    },
                    handler: (request, h) => {
                        return Ctrl.deleteHandler(request, h);
                    }
                }
            }
        ]);
    }
};
