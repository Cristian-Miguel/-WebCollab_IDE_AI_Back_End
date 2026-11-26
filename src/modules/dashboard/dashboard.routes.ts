import { Router } from 'express';
import { DashboardController } from './dashboard.controller';
import { AuthMiddleware } from '../auth/auth_middleware';
import { asyncWrapper } from '../../core/config/async_wrapper';

const router = Router();
const dashboardController = new DashboardController();

/**
 * @route GET /api/v1/dashboard/stats
 * @desc Obtiene métricas reales desde PostgreSQL para el módulo de Dashboard
 * @access Private (Requiere JWT)
 */
router.get(
    '/stats',
    asyncWrapper(AuthMiddleware.validateToken),
    asyncWrapper(dashboardController.getStats)
);

export default router;
