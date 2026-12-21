import Joi from 'joi';
import BaseModel from '../base/BaseModel.js';

export const tableName = 'sms_subscribers';

export default class SmsSubscriberModel extends BaseModel {

    constructor() {
        super();
        this.tableName = tableName;
        // The consent record stays on the server; the admin list doesn't need it
        this.hidden = ['consent_text', 'ip', 'user_agent', 'confirmation_sent_at'];
        this.schema = {
            id: Joi.string().uuid(),
            phone: Joi.string().max(20),
            status: Joi.string().valid('pending', 'active', 'opted_out'),
            source: Joi.string().valid('form', 'order'),
            consented_at: Joi.date(),
            confirmed_at: Joi.date().allow(null),
            opted_out_at: Joi.date().allow(null),
            last_sent_at: Joi.date().allow(null),
            created_at: Joi.date(),
            updated_at: Joi.date().allow(null)
        };
    }
}
