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
     * Obtiene las sesiones colaborativas activas donde el usuario autenticado es propietario
     * o tiene un registro existente en ParticipanteSesion.
     */
    public async listActiveSessions(userId: string): Promise<ActiveSessionListItem[]> {
        if (!userId) {
            throw new AppException('JWT_INVALID');
        }

        return await this.sessionRepository.findActiveSessionsForUser(userId);
    }

    /**
     * Obtiene el detalle de una sesión (GET /api/v1/sessions/:id) validando estrictamente que el usuario
     * sea propietario o tenga un registro existente en ParticipanteSesion. Si no pertenece, rechaza con 403 Forbidden.
     */
    public async getSessionDetailsForMember(
        sessionId: string,
        userId: string
    ): Promise<{
        session: SesionColaborativa;
        participant: ParticipantWithUser | null;
        participants: ParticipantWithUser[];
    }> {
        if (!userId) {
            throw new AppException('JWT_INVALID');
        }

        const session = await this.sessionRepository.findById(sessionId);
        if (!session || session.estado !== 'ACTIVA') {
            throw new AppException('NOT_FOUND');
        }

        const isOwner = session.propietarioId === userId;
        const participant = await this.sessionRepository.findParticipant(sessionId, userId);

        if (!isOwner && !participant) {
            throw new AppException(
                'FORBIDDEN_RESOURCE',
                null,
                'No tienes acceso a esta sesión colaborativa. Para unirte, ingresa el UUID en "Unirse a Sesión".'
            );
        }

        const presenceSocket = new SessionPresenceSocket(this.sessionRepository);
        const { participants } = await presenceSocket.buildRealtimePresenceParticipants(sessionId);
        const currentParticipant = participants.find((p) => p.usuarioId === userId) || participant;

        return {
            session,
            participant: currentParticipant,
            participants,
        };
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
     * Expulsa a un participante o permite a un colaborador salir voluntariamente de la sesión
     * (DELETE /api/v1/sessions/:id/participants/:userId):
     * - Si requesterUserId === sesion.propietarioId: puede expulsar a cualquier colaborador (targetUserId !== propietarioId),
     *   pero NO a sí mismo por esta ruta (400 Bad Request; para borrar la sesión usa DELETE /api/v1/sessions/:id).
     * - Si requesterUserId !== sesion.propietarioId: SOLO puede expulsarse/salirse a sí mismo (requesterUserId === targetUserId).
     *   Si intenta expulsar a otro usuario o al propietario, retorna 403 Forbidden.
     * - Elimina físicamente (`delete`) el registro del usuario en `ParticipanteSesion` en PostgreSQL.
     * - Ejecuta SREM en Redis (`session:<id>:active_users`).
     * - Emite 'user_kicked' y 'session_removed', fuerza su salida de Socket.IO y cierra su conexión en `/yjs-ws`.
     * - Emite la lista actualizada de presencia a los demás participantes.
     */
    public async kickParticipant(
        sessionId: string,
        targetUserId: string,
        requesterUserId: string
    ): Promise<{
        sessionId: string;
        kickedUserId: string;
        isSelfLeave: boolean;
        participants: ParticipantWithUser[];
    }> {
        if (!requesterUserId) {
            throw new AppException('JWT_INVALID');
        }

        const session = await this.sessionRepository.findById(sessionId);
        if (!session) {
            throw new AppException('NOT_FOUND');
        }

        const isRequesterOwner = session.propietarioId === requesterUserId;

        if (isRequesterOwner) {
            if (targetUserId === session.propietarioId) {
                throw new AppException(
                    'VALIDATION_FAILED',
                    null,
                    'El propietario de la sesión no puede expulsarse a sí mismo. Para eliminar la sesión utiliza DELETE /api/v1/sessions/:id.'
                );
            }
        } else {
            // Si no es el propietario, SOLO puede expulsarse/salirse a sí mismo
            if (targetUserId !== requesterUserId || targetUserId === session.propietarioId) {
                throw new AppException(
                    'FORBIDDEN_RESOURCE',
                    null,
                    'No tienes permisos para expulsar a otros participantes de la sesión.'
                );
            }
        }

        const participant = await this.sessionRepository.findParticipant(sessionId, targetUserId);
        if (!participant) {
            throw new AppException('NOT_FOUND', null, 'El participante indicado no pertenece a esta sesión.');
        }

        // Eliminar físicamente (delete) el registro de ParticipanteSesion en PostgreSQL
        await this.sessionRepository.removeParticipantFromSession(sessionId, targetUserId);

        // Ejecutar SREM en Redis, cerrar /yjs-ws, emitir user_kicked / session_removed y actualizar presencia
        await SessionPresenceSocket.kickParticipantFromRoom(sessionId, targetUserId, requesterUserId);

        const presenceSocket = new SessionPresenceSocket(this.sessionRepository);
        const { participants } = await presenceSocket.buildRealtimePresenceParticipants(sessionId);

        return {
            sessionId,
            kickedUserId: targetUserId,
            isSelfLeave: targetUserId === requesterUserId,
            participants,
        };
    }

    /**
     * Une a un usuario autenticado a una sesión colaborativa existente mediante su UUID ("Unirse a Sesión"),
     * validando el límite estricto de máximo 4 participantes activos y creando o reactivando su registro en ParticipanteSesion.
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
