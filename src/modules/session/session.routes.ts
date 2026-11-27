import { Router } from 'express';
import { SessionController } from './session.controller';
import {
    validateCreateSession,
    validateJoinSession,
    validateKickParticipant,
} from './session.validator';
import { AuthMiddleware } from '../../modules/auth/auth_middleware';
import { asyncWrapper } from '../../core/config/async_wrapper';

const router = Router();
const sessionController: SessionController = new SessionController();

/**
 * @route GET /api/v1/sessions
 * @desc Lista las sesiones colaborativas activas donde el usuario autenticado es propietario o tiene registro en ParticipanteSesion
 * @access Private (Requiere JWT)
 */
router.get(
    '/',
    asyncWrapper(AuthMiddleware.validateToken),
    asyncWrapper(sessionController.listSessions)
);

/**
 * @route GET /api/v1/sessions/:id
 * @desc Obtiene el detalle de una sesión validando que el usuario sea propietario o tenga un registro existente en ParticipanteSesion
 * @access Private (Requiere JWT)
 */
router.get(
    '/:id',
    asyncWrapper(AuthMiddleware.validateToken),
    validateJoinSession,
    asyncWrapper(sessionController.getSessionById)
);

/**
 * @route POST /api/v1/sessions
 * @desc Crea una nueva sesión colaborativa
 * @access Private (Requiere JWT)
 */
router.post(
    '/',
    asyncWrapper(AuthMiddleware.validateToken),
    validateCreateSession,
    asyncWrapper(sessionController.createSession)
);

/**
 * @route POST /api/v1/sessions/:id/join
 * @desc Une al usuario autenticado a una sesión colaborativa existente mediante su UUID (máx 4 usuarios activos)
 * @access Private (Requiere JWT)
 */
router.post(
    '/:id/join',
    asyncWrapper(AuthMiddleware.validateToken),
    validateJoinSession,
    asyncWrapper(sessionController.joinSession)
);

/**
 * @route DELETE /api/v1/sessions/:id/participants/:userId
 * @desc Expulsa a un participante (Propietario) o permite a un colaborador salir voluntariamente de la sesión
 * @access Private (Requiere JWT)
 */
router.delete(
    '/:id/participants/:userId',
    asyncWrapper(AuthMiddleware.validateToken),
    validateKickParticipant,
    asyncWrapper(sessionController.kickParticipant)
);

/**
 * @route DELETE /api/v1/sessions/:id
 * @desc Elimina/cierra una sesión colaborativa validando estrictamente que el usuario autenticado sea su propietario
 * @access Private (Requiere JWT - Solo Propietario)
 */
router.delete(
    '/:id',
    asyncWrapper(AuthMiddleware.validateToken),
    validateJoinSession,
    asyncWrapper(sessionController.deleteSession)
);

export default router;
