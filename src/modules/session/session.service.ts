import { SesionColaborativa } from '@prisma/client';
import {
    SessionRepository,
    CreateSessionData,
    JoinSessionResult,
    ActiveSessionListItem,
    ParticipantWithUser,
} from './session.repository';
import { SessionPresenceSocket } from './session.presence.socket';
import { AppException } from '../../core/exception/app_exception';

export interface CreateSessionDto {
    nombre: string;
    descripcion?: string;
}

export class SessionService {
    private sessionRepository: SessionRepository;

    constructor(sessionRepository: SessionRepository = new SessionRepository()) {
        this.sessionRepository = sessionRepository;
    }

    /**
     * Crea una nueva sesión colaborativa para un usuario autenticado.
     */
    public async createSession(dto: CreateSessionDto, userId: string): Promise<SesionColaborativa> {
        if (!userId) {
            throw new AppException('JWT_INVALID');
        }

        const data: CreateSessionData = {
            nombre: dto.nombre.trim(),
            descripcion: dto.descripcion?.trim(),
            propietarioId: userId,
        };

        return await this.sessionRepository.createSessionTransaction(data);
    }

    /**
     * Obtiene las sesiones colaborativas activas donde el usuario autenticado es propietario o participante.
     */
    public async listActiveSessions(userId: string): Promise<ActiveSessionListItem[]> {
        if (!userId) {
            throw new AppException('JWT_INVALID');
        }

        return await this.sessionRepository.findActiveSessionsForUser(userId);
    }

    /**
     * Elimina o marca como CERRADA una sesión colaborativa validando estrictamente que
     * req.user.id === sesion.propietarioId (403 Forbidden si no es el propietario, 404 si no existe).
     * Limpia su clave en Redis y emite un evento Socket.IO 'session_deleted' a la sala.
     */
    public async deleteSession(sessionId: string, userId: string): Promise<SesionColaborativa> {
        if (!userId) {
            throw new AppException('JWT_INVALID');
        }

        const session = await this.sessionRepository.findById(sessionId);
        if (!session) {
            throw new AppException('NOT_FOUND');
        }

        if (session.propietarioId !== userId) {
            throw new AppException(
                'FORBIDDEN_RESOURCE',
                null,
                'Solo el propietario de la sesión colaborativa puede eliminarla.'
            );
        }

        const closedSession = await this.sessionRepository.closeSessionTransaction(sessionId);

        // Limpiar clave de presencia en Redis y emitir evento Socket.IO 'session_deleted' a la sala
        SessionPresenceSocket.emitSessionDeleted(sessionId, userId);

        return closedSession;
    }

    /**
     * Expulsa a un participante de la sesión colaborativa (DELETE /api/v1/sessions/:id/participants/:userId):
     * - Valida que req.user.sub === sesion.propietarioId (403 Forbidden si no es propietario, 404 si no existe).
     * - Valida que el propietario no pueda expulsarse a sí mismo (400 Bad Request).
     * - Elimina/desactiva el registro en ParticipanteSesion, ejecuta SREM en Redis, emite 'user_kicked'
     *   dirigido al usuario expulsado, fuerza su desconexión de la sala y actualiza la lista de presencia del resto.
     */
    public async kickParticipant(
        sessionId: string,
        targetUserId: string,
        requesterUserId: string
    ): Promise<{
        sessionId: string;
        kickedUserId: string;
        participants: ParticipantWithUser[];
    }> {
        if (!requesterUserId) {
            throw new AppException('JWT_INVALID');
        }

        const session = await this.sessionRepository.findById(sessionId);
        if (!session) {
            throw new AppException('NOT_FOUND');
        }

        if (session.propietarioId !== requesterUserId) {
            throw new AppException(
                'FORBIDDEN_RESOURCE',
                null,
                'Solo el propietario de la sesión puede expulsar participantes.'
            );
        }

        if (targetUserId === requesterUserId || targetUserId === session.propietarioId) {
            throw new AppException(
                'VALIDATION_FAILED',
                null,
                'El propietario de la sesión no puede expulsarse a sí mismo.'
            );
        }

        const participant = await this.sessionRepository.findParticipant(sessionId, targetUserId);
        if (!participant) {
            throw new AppException('NOT_FOUND', null, 'El participante indicado no pertenece a esta sesión.');
        }

        await this.sessionRepository.removeParticipantFromSession(sessionId, targetUserId);
        await SessionPresenceSocket.kickParticipantFromRoom(sessionId, targetUserId, requesterUserId);

        const presenceSocket = new SessionPresenceSocket(this.sessionRepository);
        const { participants } = await presenceSocket.buildRealtimePresenceParticipants(sessionId);

        return {
            sessionId,
            kickedUserId: targetUserId,
            participants,
        };
    }

    /**
     * Une a un usuario autenticado a una sesión colaborativa existente validando
     * el límite estricto de máximo 4 participantes activos (HU-06-08).
     * Emite el evento 'user_joined' con la lista actualizada de participantes.
     */
    public async joinSession(sessionId: string, userId: string): Promise<JoinSessionResult> {
        if (!userId) {
            throw new AppException('JWT_INVALID');
        }

        const result = await this.sessionRepository.joinSessionTransaction(sessionId, userId);

        // Emitir evento 'user_joined' por WebSocket con la lista actualizada de participantes
        SessionPresenceSocket.emitUserJoined(sessionId, result.participants);

        return result;
    }

    /**
     * Obtiene una sesión por su identificador único.
     */
    public async getSessionById(sessionId: string): Promise<SesionColaborativa> {
        const session = await this.sessionRepository.findById(sessionId);
        if (!session) {
            throw new AppException('NOT_FOUND');
        }
        return session;
    }
}
