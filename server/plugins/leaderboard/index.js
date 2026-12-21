import Boom from '@hapi/boom';
import { getLeaderboard } from './Leaderboard.js';

// GET /leaderboard: the storefront's top customers (selloutPizza/specs/011-leaderboard)
export const leaderboardPlugin = {
    name: 'leaderboardPlugin',
    version: '1.0.0',
    register: async function (server, options) {
        server.route([
            {
                method: 'GET',
                path: '/leaderboard',
                options: {
                    description: 'The top customers by paid orders, as first name and last initial only',
                    auth: { strategies: ['apiKey', 'adminBearer'] },
                    handler: async (request, h) => {
                        try {
                            return h.apiSuccess(await getLeaderboard({}, request.app.trx));
                        }
                        catch (err) {
                            global.logger.error(err);
                            throw Boom.badImplementation();
                        }
                    }
                }
            }
        ]);
    }
};
