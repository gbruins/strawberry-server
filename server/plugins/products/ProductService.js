import Boom from '@hapi/boom';
import ProductModel from './ProductModel.js';
import BaseService from '../base/BaseService.js';
import db from '../../db/knex.js';

export default class ProductService extends BaseService {

    constructor() {
        super(new ProductModel());
    }


    /**
     * A product must point at one of the tenant's product types: the type decides whether the
     * product counts toward a service's inventory and per-order cap.
     */
    async assertProductTypeExists(value, trx = db) {
        const type = await trx('product_types').where({ value }).first('id');

        if(!type) {
            throw Boom.badRequest('Unknown product type', { code: 'unknown_product_type' });
        }
    }


    getValidationSchemaForAdd() {
        const schema = withoutImageUrls(super.getValidationSchemaForAdd());
        schema.product_type = schema.product_type.required();

        return schema;
    }


    getValidationSchemaForUpdate() {
        return withoutImageUrls(super.getValidationSchemaForUpdate());
    }


    // An emptied alt-text field means "use the title", stored as null
    prepareForUpsert(data) {
        const payload = super.prepareForUpsert(data);

        if(!Array.isArray(payload) && payload.image_alt === '') {
            payload.image_alt = null;
        }

        return payload;
    }

}


// The picture URLs belong to the server (Constitution I): the generic product routes can't set them
function withoutImageUrls(schema) {
    const copy = { ...schema };
    delete copy.image;
    delete copy.image_thumb;

    return copy;

}
