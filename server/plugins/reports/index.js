import Joi from 'joi';
import ReportController from './ReportController.js';
import { DEFAULT_RANGE, RANGE_KEYS } from './reportRange.js';

// Reporting for the admin dashboard (selloutPizza/specs/007-admin-dashboard). Admin sessions
// only: the storefront's API key must never reach sales figures (constitution II).
export const reportsPlugin = {
    name: 'reportsPlugin',
    version: '1.0.0',
    register: async function (server, options) {
        const Ctrl = new ReportController();

        server.route([
            {
                method: 'GET',
                path: '/reports/dashboard',
                handler: (request, h) => Ctrl.dashboardHandler(request, h),
                options: {
                    description: 'Sales, sell-through, funnel, customer and timing figures for the admin dashboard',
                    auth: {
                        strategies: ['adminBearer']
                    },
                    validate: {
                        query: Joi.object({
                            range: Joi.string().valid(...RANGE_KEYS).default(DEFAULT_RANGE)
                        })
                    }
                }
            }
        ]);
    }
};
