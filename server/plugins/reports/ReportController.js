import { buildDashboardReport } from './DashboardReport.js';

export default class ReportController {

    /**
     * GET /reports/dashboard?range=30d|90d|all — the admin home page's figures for the signed-in
     * admin's shop (selloutPizza/specs/007-admin-dashboard/contracts/dashboard-report.md).
     */
    async dashboardHandler(request, h) {
        const report = await buildDashboardReport({ rangeKey: request.query.range, tenantId: request.app.tenantId, now: new Date() }, request.app.trx);
        return h.apiSuccess(report);
    }
}
