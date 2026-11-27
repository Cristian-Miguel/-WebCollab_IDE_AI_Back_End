import { NextFunction, Request, Response } from 'express';
import { SessionService, CreateSessionDto } from './session.service';
import { SuccessResponse } from '../../core/model/success';
import { SUCCESS_CODES, SUCCESS_MESSAGES } from '../../core/const/sucess_message';
import { AppException } from '../../core/exception/app_exception';

export class SessionController {
    private sessionService: SessionService;

    constructor(sessionService: SessionService = new SessionService()) {
        this.sessionService = sessionService;
    }

    /**
     * Handler para listar las sesiones colaborativas activas donde el usuario autenticado
     * es propietario o tiene un registro existente en ParticipanteSesion (GET /api/v1/sessions).
     */
    public listSessions = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const userId = req.user?.sub;
            if (!userId) {
                throw new AppException('JWT_INVALID');
            }

            const sessions = await this.sessionService.listActiveSessions(userId);

            const response = new SuccessResponse(
                sessions,
                SUCCESS_MESSAGES.DATA_FETCHED,
                SUCCESS_CODES.OK
            );

            res.status(response.httpCode).json(response.body);
        } catch (error) {
            next(error);
        }
    };

    /**
     * Handler para obtener el detalle de una sesión colaborativa (GET /api/v1/sessions/:id)
     * validando que el usuario autenticado sea propietario o tenga membresía activa en ParticipanteSesion (403 si no pertenece).
     */
    public getSessionById = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const userId = req.user?.sub;
            if (!userId) {
                throw new AppException('JWT_INVALID');
            }

            const sessionId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
            const sessionDetails = await this.sessionService.getSessionDetailsForMember(sessionId, userId);

            const response = new SuccessResponse(
                sessionDetails,
                SUCCESS_MESSAGES.DATA_FETCHED,
                SUCCESS_CODES.OK
            );

            res.status(response.httpCode).json(response.body);
        } catch (error) {
            next(error);
        }
    };

    /**
     * Handler para eliminar/cerrar una sesión colaborativa (DELETE /api/v1/sessions/:id).
     * Valida estrictamente que req.user.sub === sesion.propietarioId (403 Forbidden si no es propietario, 404 si no existe).
     */
    public deleteSession = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const userId = req.user?.sub;
            if (!userId) {
                throw new AppException('JWT_INVALID');
            }

            const sessionId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
            const deletedSession = await this.sessionService.deleteSession(sessionId, userId);

            const response = new SuccessResponse(
                deletedSession,
                SUCCESS_MESSAGES.OPERATION_SUCCESSFUL,
                SUCCESS_CODES.OK
            );

            res.status(response.httpCode).json(response.body);
        } catch (error) {
            next(error);
        }
    };

    /**
     * Handler para expulsar a un participante o salir voluntariamente de la sesión colaborativa
     * (DELETE /api/v1/sessions/:id/participants/:userId).
     */
    public kickParticipant = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const requesterUserId = req.user?.sub;
            if (!requesterUserId) {
                throw new AppException('JWT_INVALID');
            }

            const sessionId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
            const targetUserId = Array.isArray(req.params.userId)
                ? req.params.userId[0]
                : req.params.userId;

            const result = await this.sessionService.kickParticipant(
                sessionId,
                targetUserId,
                requesterUserId
            );

            const response = new SuccessResponse(
                result,
                SUCCESS_MESSAGES.OPERATION_SUCCESSFUL,
                SUCCESS_CODES.OK
            );

            res.status(response.httpCode).json(response.body);
        } catch (error) {
            next(error);
        }
    };

    /**
     * Handler para crear una nueva sesión colaborativa (POST /api/v1/sessions).
     * Devuelve el objeto de sesión creado con su UUID y código 201 Created.
     */
    public createSession = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const userId = req.user?.sub;
            if (!userId) {
                throw new AppException('JWT_INVALID');
            }

            const dto: CreateSessionDto = req.body;
            const session = await this.sessionService.createSession(dto, userId);

            const response = new SuccessResponse(
                session,
                SUCCESS_MESSAGES.SESSION_CREATED,
                SUCCESS_CODES.CREATED
            );

            res.status(response.httpCode).json(response.body);
        } catch (error) {
            next(error);
        }
    };

    /**
     * Handler para unirse a una sesión colaborativa existente mediante su UUID (POST /api/v1/sessions/:id/join).
     * Valida el límite de 4 usuarios activos y devuelve 200 OK con la lista de participantes.
     */
    public joinSession = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        try {
            const userId = req.user?.sub;
            if (!userId) {
                throw new AppException('JWT_INVALID');
            }

            const sessionId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
            const result = await this.sessionService.joinSession(sessionId, userId);

            const response = new SuccessResponse(
                result,
                SUCCESS_MESSAGES.SESSION_JOINED,
                SUCCESS_CODES.OK
            );

            res.status(response.httpCode).json(response.body);
        } catch (error) {
            next(error);
        }
    };
}
