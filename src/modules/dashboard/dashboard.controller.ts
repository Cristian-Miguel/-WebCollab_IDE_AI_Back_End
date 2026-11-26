import { NextFunction, Request, Response } from 'express';
import { DashboardService } from './dashboard.service';
import { SuccessResponse } from '../../core/model/success';
import { SUCCESS_CODES, SUCCESS_MESSAGES } from '../../core/const/sucess_message';
import { AppException } from '../../core/exception/app_exception';

export class DashboardController {
    private dashboardService: DashboardService;

    constructor(dashboardService: DashboardService = new DashboardService()) {
        this.dashboardService = dashboardService;
    }

    /**
     * Handler para obtener estadísticas reales del dashboard (GET /api/v1/dashboard/stats).
     */
    public getStats = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const userId = req.user?.sub;
            if (!userId) {
                throw new AppException('JWT_INVALID');
            }

            const stats = await this.dashboardService.getDashboardStats(userId);

            const response = new SuccessResponse(
                stats,
                SUCCESS_MESSAGES.DATA_FETCHED,
                SUCCESS_CODES.OK
            );

            res.status(response.httpCode).json(response.body);
        } catch (error) {
            next(error);
        }
    };
}
