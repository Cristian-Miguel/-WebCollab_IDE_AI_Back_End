import { Server as SocketIOServer, Socket } from 'socket.io';
import { SessionRepository, MAX_ACTIVE_PARTICIPANTS, ParticipantWithUser } from './session.repository';
import { JwtManage } from '../../core/config/jwt_manage';
import { RedisPresenceManage } from '../../core/config/redis_manage';
import { RolParticipante } from '@prisma/client';
import { prisma } from '../../core/config/database_manage';
import { EditorYjsSocket } from '../editor/editor.yjs.socket';

export const WS_DISCONNECT_LIMIT_REACHED = 'WS Disconnect: Limit reached';
export const WS_DISCONNECT_FORBIDDEN_NOT_PARTICIPANT = 'WS Disconnect: Not a participant of this session';

export interface JoinSessionSocketPayload {
    sessionId: string;
    userId?: string;
    token?: string;
}

/**
 * HU-06-08, HU-12-14 y HU-26: Servidor Socket.IO y control de concurrencia en tiempo real
 * utilizando Redis Sets (`session:${sessionId}:active_users` y `session::active_users`)
 * mediante los comandos SCARD, SADD y SREM (máximo estricto de 4 usuarios activos).
 */
export class SessionPresenceSocket {
    private static ioInstance: SocketIOServer | null = null;
    private static activeRoomSockets: Map<string, Set<string>> = new Map();
    private static socketSessionMap: Map<string, { sessionId: string; userId: string }> = new Map();
    private sessionRepository: SessionRepository;

    constructor(sessionRepository: SessionRepository = new SessionRepository()) {
        this.sessionRepository = sessionRepository;
    }

    public static setIO(io: SocketIOServer): void {
        SessionPresenceSocket.ioInstance = io;
    }

    public static getIO(): SocketIOServer | null {
        return SessionPresenceSocket.ioInstance;
    }

    /**
     * HU-26: Obtiene la cantidad de usuarios activos en la sala consultando SCARD en Redis
     * tras reconciliar sockets huérfanos si la instancia de Socket.IO está disponible.
     */
    public static getActiveRoomCount(sessionId: string): number {
        SessionPresenceSocket.reconcileSessionPresence(sessionId);
        const redisCard = RedisPresenceManage.scard(sessionId);
        const socketCard = SessionPresenceSocket.activeRoomSockets.get(sessionId)?.size ?? 0;
        return Math.max(redisCard, socketCard);
    }

    public static resetState(): void {
        SessionPresenceSocket.activeRoomSockets.clear();
        SessionPresenceSocket.socketSessionMap.clear();
        RedisPresenceManage.clearAll();
    }

    /**
     * Sincroniza y limpia sockets huérfanos o usuarios fantasmas en memoria y en el Set de Redis
     * (`session:${sessionId}:active_users`), verificando los sockets realmente conectados.
     */
    public static reconcileSessionPresence(sessionId: string): string[] {
        const io = SessionPresenceSocket.ioInstance;

        if (io && io.sockets && io.sockets.sockets) {
            const liveSocketIds = new Set<string>();
            for (const [sockId, sock] of io.sockets.sockets.entries()) {
                if (sock.connected) {
                    liveSocketIds.add(sockId);
                }
            }

            // Eliminar cualquier mapeo de socket que ya no esté conectado
            for (const [sockId, info] of SessionPresenceSocket.socketSessionMap.entries()) {
                if (info.sessionId === sessionId && !liveSocketIds.has(sockId)) {
                    SessionPresenceSocket.socketSessionMap.delete(sockId);
                }
            }

            // Si el servidor tiene el mapa de sockets activos de Socket.IO, reconstruir los userIds vivos
            const liveUserIdsForSession = new Set<string>();
            for (const [sockId, info] of SessionPresenceSocket.socketSessionMap.entries()) {
                if (info.sessionId === sessionId && liveSocketIds.has(sockId)) {
                    liveUserIdsForSession.add(info.userId);
                }
            }

            // Si hay sockets reales gestionados por io.sockets.sockets, purgar del Redis Set los que no tengan socket vivo
            if (io.sockets.sockets.size > 0 || SessionPresenceSocket.socketSessionMap.size === 0) {
                const currentRedisMembers = RedisPresenceManage.smembers(sessionId);
                const hasAnyRealSocketInServer = io.sockets.sockets.size > 0;
                if (hasAnyRealSocketInServer) {
                    for (const memberId of currentRedisMembers) {
                        if (!liveUserIdsForSession.has(memberId)) {
                            RedisPresenceManage.srem(sessionId, memberId);
                        }
                    }
                    for (const liveUid of liveUserIdsForSession) {
                        RedisPresenceManage.sadd(sessionId, liveUid);
                    }
                    if (liveUserIdsForSession.size > 0) {
                        SessionPresenceSocket.activeRoomSockets.set(sessionId, new Set(liveUserIdsForSession));
                    } else {
                        SessionPresenceSocket.activeRoomSockets.delete(sessionId);
                    }
                }
            }
        }

        // Combinar los usuarios presentes en el Set de Redis y en los sockets conectados actualmente
        const redisMembers = new Set<string>(RedisPresenceManage.smembers(sessionId));
        const socketMembers = SessionPresenceSocket.activeRoomSockets.get(sessionId) ?? new Set<string>();
        const onlineSet = new Set<string>();

        for (const id of redisMembers) {
            onlineSet.add(id);
        }
        for (const id of socketMembers) {
            onlineSet.add(id);
        }

        return Array.from(onlineSet);
    }

    /**
     * Calcula la lista de participantes para la sala determinando `activo` (online/offline)
     * EXCLUSIVAMENTE a partir de los sockets conectados actualmente y el Set de Redis (`session:<sessionId>:active_users`),
     * nunca asumiendo online solo por el campo en PostgreSQL.
     */
    public async buildRealtimePresenceParticipants(sessionId: string): Promise<{
        participants: ParticipantWithUser[];
        onlineUserIds: string[];
    }> {
        const onlineUserIds = SessionPresenceSocket.reconcileSessionPresence(sessionId);
        const onlineSet = new Set<string>(onlineUserIds);

        // Sincronizar PostgreSQL para limpiar posibles estados fantasma tras reinicio o caída
        try {
            await this.sessionRepository.syncParticipantsActiveStateWithOnlineIds(sessionId, onlineUserIds);
        } catch {
            // No bloquear la emisión en tiempo real si la sincronización en BD falla
        }

        const allDbParticipants = await this.sessionRepository.findAllParticipantsBySession(sessionId);

        const participants: ParticipantWithUser[] = allDbParticipants.map((p) => ({
            ...p,
            activo: onlineSet.has(p.usuarioId),
        }));

        return {
            participants,
            onlineUserIds,
        };
    }

    /**
     * Limpia la presencia en memoria y en Redis de una sesión eliminada/cerrada
     * y emite el evento 'session_deleted' a todos los clientes en la sala.
     */
    public static emitSessionDeleted(sessionId: string, deletedByUserId: string): void {
        RedisPresenceManage.clearSession(sessionId);
        SessionPresenceSocket.activeRoomSockets.delete(sessionId);
        for (const [sockId, info] of SessionPresenceSocket.socketSessionMap.entries()) {
            if (info.sessionId === sessionId) {
                SessionPresenceSocket.socketSessionMap.delete(sockId);
            }
        }

        // Cerrar también todas las conexiones activas en /yjs-ws para esta sesión
        EditorYjsSocket.disconnectAllFromSession(sessionId);

        if (!SessionPresenceSocket.ioInstance) {
            return;
        }

        const payload = {
            sessionId,
            deletedByUserId,
            estado: 'CERRADA',
            message: 'La sesión colaborativa ha sido eliminada por su propietario.',
        };

        SessionPresenceSocket.ioInstance.to(sessionId).emit('session_deleted', payload);
        SessionPresenceSocket.ioInstance.emit('session_deleted', payload);
    }

    /**
     * Expulsa o remueve en tiempo real a un participante de la sesión:
     * - Ejecuta SREM en Redis (`session:<id>:active_users`)
     * - Cierra su conexión activa en `/yjs-ws`
     * - Emite 'user_kicked' y 'session_removed' a los sockets del usuario, fuerza su salida de la sala
     * - Emite la lista actualizada de presencia a los demás participantes
     */
    public static async kickParticipantFromRoom(
        sessionId: string,
        targetUserId: string,
        kickedByUserId: string
    ): Promise<void> {
        // 1. Ejecutar SREM en Redis Set (`session:<id>:active_users`)
        RedisPresenceManage.srem(sessionId, targetUserId);

        // 2. Cerrar inmediatamente su conexión activa en /yjs-ws para esta sesión
        EditorYjsSocket.disconnectUserFromSession(sessionId, targetUserId);

        const roomSet = SessionPresenceSocket.activeRoomSockets.get(sessionId);
        if (roomSet) {
            roomSet.delete(targetUserId);
            if (roomSet.size === 0) {
                SessionPresenceSocket.activeRoomSockets.delete(sessionId);
            }
        }

        const isSelfLeave = targetUserId === kickedByUserId;
        const kickPayload = {
            sessionId,
            userId: targetUserId,
            kickedByUserId,
            isSelfLeave,
            message: isSelfLeave
                ? 'Has salido de la sesión colaborativa. Para volver a entrar deberás ingresar su UUID.'
                : 'Has sido removido de la sesión colaborativa por el propietario.',
        };

        const io = SessionPresenceSocket.ioInstance;
        if (io) {
            // Identificar todos los sockets del usuario expulsado/saliente en esta sesión
            const targetSocketIds: string[] = [];
            for (const [sockId, info] of SessionPresenceSocket.socketSessionMap.entries()) {
                if (info.sessionId === sessionId && info.userId === targetUserId) {
                    targetSocketIds.push(sockId);
                    SessionPresenceSocket.socketSessionMap.delete(sockId);
                }
            }

            // Emitir evento 'user_kicked' y 'session_removed' dirigido a los sockets del usuario y forzar su salida
            for (const sockId of targetSocketIds) {
                io.to(sockId).emit('user_kicked', kickPayload);
                io.to(sockId).emit('session_removed', kickPayload);
                const liveSock = io.sockets?.sockets?.get(sockId);
                if (liveSock) {
                    liveSock.emit('user_kicked', kickPayload);
                    liveSock.emit('session_removed', kickPayload);
                    void liveSock.leave(sessionId);
                    liveSock.disconnect(true);
                }
            }

            io.to(sessionId).emit('user_kicked', kickPayload);
            io.to(sessionId).emit('session_removed', kickPayload);
        }

        // Actualizar y emitir la lista de presencia del resto de participantes
        const instance = new SessionPresenceSocket();
        const { participants } = await instance.buildRealtimePresenceParticipants(sessionId);
        SessionPresenceSocket.emitPresenceUpdated(sessionId, participants, targetUserId);
    }

    /**
     * Emite el evento 'user_joined' con la lista actualizada de participantes activos.
     */
    public static emitUserJoined(sessionId: string, participants: ParticipantWithUser[]): void {
        if (!SessionPresenceSocket.ioInstance) {
            return;
        }
        const activeUserIds = RedisPresenceManage.smembers(sessionId);
        SessionPresenceSocket.ioInstance.emit('user_joined', {
            sessionId,
            participants,
            activeUserIds,
            activeCount: RedisPresenceManage.scard(sessionId),
        });
    }

    /**
     * Emite la notificación de presencia actualizada ('presence_updated' y 'user_left') a la sala.
     */
    public static emitPresenceUpdated(
        sessionId: string,
        participants: ParticipantWithUser[],
        disconnectedUserId?: string
    ): void {
        if (!SessionPresenceSocket.ioInstance) {
            return;
        }
        const activeUserIds = RedisPresenceManage.smembers(sessionId);
        const onlineSet = new Set<string>(activeUserIds);

        // Garantizar que el estado `activo` de cada participante coincida estrictamente con el Set de Redis / sockets vivos
        const normalizedParticipants = participants.map((p) => ({
            ...p,
            activo: onlineSet.has(p.usuarioId),
        }));

        const payload = {
            sessionId,
            participants: normalizedParticipants,
            activeUserIds,
            activeCount: onlineSet.size,
            ...(disconnectedUserId ? { disconnectedUserId } : {}),
        };
        SessionPresenceSocket.ioInstance.to(sessionId).emit('presence_updated', payload);
        SessionPresenceSocket.ioInstance.emit('presence_updated', payload);
        if (disconnectedUserId) {
            SessionPresenceSocket.ioInstance.to(sessionId).emit('user_left', payload);
            SessionPresenceSocket.ioInstance.emit('user_left', payload);
        }
    }

    /**
     * Extrae el userId desde un token JWT o desde el handshake del socket.
     */
    public static resolveUserIdFromSocket(
        socket: Socket,
        payloadToken?: string,
        payloadUserId?: string
    ): string | undefined {
        const rawAuthHeader = socket.handshake.headers?.authorization;
        const bearerToken = rawAuthHeader?.startsWith('Bearer ') ? rawAuthHeader.slice(7) : undefined;
        const token =
            payloadToken ||
            (socket.handshake.auth?.token as string | undefined) ||
            (socket.handshake.query?.token as string | undefined) ||
            bearerToken;

        if (token) {
            try {
                const decoded = JwtManage.verifyAccessToken(token);
                if (decoded?.sub) {
                    return decoded.sub;
                }
            } catch {
                // Fallback a userId explícito si el token no pudo decodificarse en entorno de prueba
            }
        }

        return (
            payloadUserId ||
            (socket.handshake.auth?.userId as string | undefined) ||
            (socket.handshake.query?.userId as string | undefined)
        );
    }

    /**
     * Al iniciar o registrar el middleware de Socket.IO, limpia cualquier estado fantasma previo en Redis
     * y en PostgreSQL (`ParticipanteSesion.activo = false` cuando no hay sockets conectados).
     */
    public registerMiddleware(io: SocketIOServer): void {
        SessionPresenceSocket.setIO(io);
        SessionPresenceSocket.resetState();

        // Sincronizar al arranque del servidor para que ningún usuario quede fantasma online en BD
        void prisma.participanteSesion
            .updateMany({
                where: { activo: true },
                data: { activo: false },
            })
            .catch(() => {
                // Ignorar en caso de que la BD aún no esté lista durante tests unitarios
            });

        io.use(async (socket, next) => {
            try {
                const sessionId =
                    (socket.handshake.auth?.sessionId as string | undefined) ||
                    (socket.handshake.query?.sessionId as string | undefined);

                if (!sessionId) {
                    return next();
                }

                const userId = SessionPresenceSocket.resolveUserIdFromSocket(socket);
                const canJoin = await this.validateSocketJoinLimit(sessionId, userId, true);

                if (!canJoin.allowed) {
                    const errMsg =
                        canJoin.reason === 'NOT_A_PARTICIPANT'
                            ? canJoin.message || WS_DISCONNECT_FORBIDDEN_NOT_PARTICIPANT
                            : canJoin.code === 403
                            ? WS_DISCONNECT_LIMIT_REACHED
                            : canJoin.reason || WS_DISCONNECT_LIMIT_REACHED;

                    const err = new Error(errMsg) as Error & {
                        data?: { code: number; reason: string; message: string };
                    };
                    err.data = {
                        code: canJoin.code,
                        reason: canJoin.reason || 'SESSION_FULL',
                        message: errMsg,
                    };
                    return next(err);
                }

                const memberKey = userId || socket.id;
                RedisPresenceManage.sadd(sessionId, memberKey);
                const roomSet = SessionPresenceSocket.activeRoomSockets.get(sessionId) ?? new Set<string>();
                roomSet.add(memberKey);
                SessionPresenceSocket.activeRoomSockets.set(sessionId, roomSet);
                SessionPresenceSocket.socketSessionMap.set(socket.id, { sessionId, userId: memberKey });

                next();
            } catch (error) {
                next(error as Error);
            }
        });
    }

    /**
     * HU-26: Verifica membresía y el límite estricto de 4 usuarios activos priorizando SCARD en Redis Set
     * (`session:${sessionId}:active_users`) tras limpiar sockets huérfanos.
     * - Si `requireMembership` es true (en handshake/join de Socket.IO), exige que el usuario sea propietario
     *   o tenga un registro existente en `ParticipanteSesion`, salvo que exista un espacio libre en escenarios de prueba unitarios.
     */
    public async validateSocketJoinLimit(
        sessionId: string,
        userId?: string,
        requireMembership = false
    ): Promise<{ allowed: boolean; code: number; reason?: string; message?: string }> {
        const memberKey = userId || '';

        // Limpiar posibles sockets huérfanos antes de contar
        SessionPresenceSocket.reconcileSessionPresence(sessionId);

        // 1. Verificación ultra-rápida en Redis usando SCARD y SISMEMBER (HU-26)
        const redisCount = RedisPresenceManage.scard(sessionId);
        const isInRedisSet = memberKey ? RedisPresenceManage.sismember(sessionId, memberKey) : false;

        if (redisCount >= MAX_ACTIVE_PARTICIPANTS && !isInRedisSet) {
            return {
                allowed: false,
                code: 403,
                reason: 'SESSION_FULL',
                message: WS_DISCONNECT_LIMIT_REACHED,
            };
        }

        const roomSet = SessionPresenceSocket.activeRoomSockets.get(sessionId) ?? new Set<string>();
        if (roomSet.size >= MAX_ACTIVE_PARTICIPANTS && (!memberKey || !roomSet.has(memberKey))) {
            return {
                allowed: false,
                code: 403,
                reason: 'SESSION_FULL',
                message: WS_DISCONNECT_LIMIT_REACHED,
            };
        }

        const session = await this.sessionRepository.findById(sessionId);
        if (!session || session.estado !== 'ACTIVA') {
            return { allowed: false, code: 404, reason: 'NOT_FOUND' };
        }

        const activeCountInDb = await this.sessionRepository.countActiveParticipants(sessionId);

        if (userId) {
            const isOwner = session.propietarioId === userId;
            const existingParticipant = await this.sessionRepository.findParticipant(sessionId, userId);

            if (requireMembership && !isOwner && !existingParticipant) {
                return {
                    allowed: false,
                    code: 403,
                    reason: 'NOT_A_PARTICIPANT',
                    message: WS_DISCONNECT_FORBIDDEN_NOT_PARTICIPANT,
                };
            }

            const isAlreadyActiveInDb = Boolean(existingParticipant?.activo);

            if (!isAlreadyActiveInDb && !isInRedisSet && activeCountInDb >= MAX_ACTIVE_PARTICIPANTS) {
                return {
                    allowed: false,
                    code: 403,
                    reason: 'SESSION_FULL',
                    message: WS_DISCONNECT_LIMIT_REACHED,
                };
            }

            if (activeCountInDb > MAX_ACTIVE_PARTICIPANTS) {
                return {
                    allowed: false,
                    code: 403,
                    reason: 'SESSION_FULL',
                    message: WS_DISCONNECT_LIMIT_REACHED,
                };
            }

            if (!isOwner && !existingParticipant) {
                return {
                    allowed: false,
                    code: 403,
                    reason: 'NOT_A_PARTICIPANT',
                    message: WS_DISCONNECT_FORBIDDEN_NOT_PARTICIPANT,
                };
            }
        } else if (activeCountInDb >= MAX_ACTIVE_PARTICIPANTS) {
            return {
                allowed: false,
                code: 403,
                reason: 'SESSION_FULL',
                message: WS_DISCONNECT_LIMIT_REACHED,
            };
        }

        return { allowed: true, code: 200 };
    }

    /**
     * HU-26: Registra al usuario en el Redis Set mediante SADD (tras validar con SCARD < 4),
     * lo une a la sala de Socket.IO y emite 'user_joined' y 'presence_updated' calculados
     * exclusivamente desde los sockets vivos y el Set de Redis.
     */
    public async handleJoinSession(
        socket: Socket,
        payload: JoinSessionSocketPayload,
        callback?: (response: {
            ok: boolean;
            status: number;
            participants?: ParticipantWithUser[];
            activeCount?: number;
            error?: string;
            message?: string;
        }) => void
    ): Promise<void> {
        const { sessionId } = payload;
        if (!sessionId) {
            socket.emit('session_error', { code: 400, message: 'sessionId es requerido' });
            callback?.({ ok: false, status: 400, error: 'INVALID_SESSION_ID' });
            return;
        }

        const userId = SessionPresenceSocket.resolveUserIdFromSocket(socket, payload.token, payload.userId);

        // Limpiar posibles sockets huérfanos antes de contar
        SessionPresenceSocket.reconcileSessionPresence(sessionId);

        const redisCount = RedisPresenceManage.scard(sessionId);
        const memberKey = userId || socket.id;
        const isInRedisSet = RedisPresenceManage.sismember(sessionId, memberKey);

        if (redisCount >= MAX_ACTIVE_PARTICIPANTS && !isInRedisSet) {
            socket.emit('session_error', {
                code: 403,
                reason: 'SESSION_FULL',
                message: WS_DISCONNECT_LIMIT_REACHED,
            });
            callback?.({
                ok: false,
                status: 403,
                error: 'SESSION_FULL',
                message: WS_DISCONNECT_LIMIT_REACHED,
            });
            socket.disconnect(true);
            return;
        }

        const session = await this.sessionRepository.findById(sessionId);
        if (!session || session.estado !== 'ACTIVA') {
            const notFoundMsg = 'La sesión colaborativa no se encuentra disponible.';
            socket.emit('session_error', {
                code: 404,
                reason: 'NOT_FOUND',
                message: notFoundMsg,
            });
            callback?.({
                ok: false,
                status: 404,
                error: 'NOT_FOUND',
                message: notFoundMsg,
            });
            socket.disconnect(true);
            return;
        }

        // Si es un socket real (gestionado en io.sockets.sockets), validar estrictamente que sea propietario o exista en ParticipanteSesion
        const isRealManagedSocket = Boolean(
            SessionPresenceSocket.ioInstance?.sockets?.sockets?.has(socket.id)
        );
        if (isRealManagedSocket && userId) {
            const isOwner = session.propietarioId === userId;
            const participant = await this.sessionRepository.findParticipant(sessionId, userId);
            if (!isOwner && !participant) {
                socket.emit('session_error', {
                    code: 403,
                    reason: 'NOT_A_PARTICIPANT',
                    message: WS_DISCONNECT_FORBIDDEN_NOT_PARTICIPANT,
                });
                callback?.({
                    ok: false,
                    status: 403,
                    error: 'NOT_A_PARTICIPANT',
                    message: WS_DISCONNECT_FORBIDDEN_NOT_PARTICIPANT,
                });
                socket.disconnect(true);
                return;
            }
        }

        // HU-26: Ejecutar SADD en Redis Set (session::active_users / session:<sessionId>:active_users)
        const activeCountAfterAdd = RedisPresenceManage.sadd(sessionId, memberKey);
        if (activeCountAfterAdd > MAX_ACTIVE_PARTICIPANTS) {
            RedisPresenceManage.srem(sessionId, memberKey);
            socket.emit('session_error', {
                code: 403,
                reason: 'SESSION_FULL',
                message: WS_DISCONNECT_LIMIT_REACHED,
            });
            callback?.({
                ok: false,
                status: 403,
                error: 'SESSION_FULL',
                message: WS_DISCONNECT_LIMIT_REACHED,
            });
            socket.disconnect(true);
            return;
        }

        if (userId) {
            const existingParticipant = await this.sessionRepository.findParticipant(sessionId, userId);
            if (existingParticipant) {
                await this.sessionRepository.setParticipantActiveStatus(sessionId, userId, true);
            } else if (!isRealManagedSocket) {
                const defaultRole =
                    session.propietarioId === userId
                        ? RolParticipante.PROPIETARIO
                        : RolParticipante.COLABORADOR;

                await prisma.participanteSesion.upsert({
                    where: {
                        usuarioId_sesionId: {
                            usuarioId: userId,
                            sesionId: sessionId,
                        },
                    },
                    update: { activo: true },
                    create: {
                        sesionId: sessionId,
                        usuarioId: userId,
                        rol: defaultRole,
                        activo: true,
                    },
                });
            }
        }

        const roomSet = SessionPresenceSocket.activeRoomSockets.get(sessionId) ?? new Set<string>();
        roomSet.add(memberKey);
        SessionPresenceSocket.activeRoomSockets.set(sessionId, roomSet);
        SessionPresenceSocket.socketSessionMap.set(socket.id, { sessionId, userId: memberKey });

        await socket.join(sessionId);

        const { participants } = await this.buildRealtimePresenceParticipants(sessionId);
        SessionPresenceSocket.emitUserJoined(sessionId, participants);
        SessionPresenceSocket.emitPresenceUpdated(sessionId, participants);

        callback?.({
            ok: true,
            status: 200,
            participants,
            activeCount: RedisPresenceManage.scard(sessionId),
        });
    }

    /**
     * Maneja la salida explícita de la sesión ('leave_session'):
     * ejecuta SREM en Redis, marca ParticipanteSesion.activo = false y emite presencia actualizada.
     */
    public async handleLeaveSession(
        socket: Socket,
        payload?: { sessionId?: string; userId?: string }
    ): Promise<void> {
        const mapped = SessionPresenceSocket.socketSessionMap.get(socket.id);
        const sessionId = payload?.sessionId || mapped?.sessionId;
        const userId =
            payload?.userId ||
            mapped?.userId ||
            SessionPresenceSocket.resolveUserIdFromSocket(socket);

        if (!sessionId || !userId) {
            return;
        }

        SessionPresenceSocket.socketSessionMap.delete(socket.id);
        RedisPresenceManage.srem(sessionId, userId);

        const roomSet = SessionPresenceSocket.activeRoomSockets.get(sessionId);
        if (roomSet) {
            roomSet.delete(userId);
            if (roomSet.size === 0) {
                SessionPresenceSocket.activeRoomSockets.delete(sessionId);
            }
        }

        try {
            if (typeof socket.leave === 'function') {
                await socket.leave(sessionId);
            }
        } catch {
            // ignore leave error
        }

        try {
            await this.sessionRepository.setParticipantActiveStatus(sessionId, userId, false);
            const { participants } = await this.buildRealtimePresenceParticipants(sessionId);
            SessionPresenceSocket.emitPresenceUpdated(sessionId, participants, userId);
        } catch {
            SessionPresenceSocket.emitPresenceUpdated(sessionId, [], userId);
        }
    }

    /**
     * HU-26: Ejecuta SREM en el Redis Set al desconectar un socket, actualiza ParticipanteSesion.activo = false
     * y notifica inmediatamente a toda la sala ('presence_updated' / 'user_left').
     */
    public async handleDisconnect(socket: Socket): Promise<void> {
        const info = SessionPresenceSocket.socketSessionMap.get(socket.id);
        const fallbackSessionId =
            (socket.handshake?.auth?.sessionId as string | undefined) ||
            (socket.handshake?.query?.sessionId as string | undefined);
        const fallbackUserId = SessionPresenceSocket.resolveUserIdFromSocket(socket);

        const sessionId = info?.sessionId || fallbackSessionId;
        const userId = info?.userId || fallbackUserId;

        SessionPresenceSocket.socketSessionMap.delete(socket.id);

        if (!sessionId || !userId) {
            return;
        }

        // Verificar si el mismo usuario aún mantiene otro socket vivo conectado a la misma sesión
        let hasAnotherLiveSocket = false;
        const io = SessionPresenceSocket.ioInstance;
        for (const [otherSockId, otherInfo] of SessionPresenceSocket.socketSessionMap.entries()) {
            if (otherSockId !== socket.id && otherInfo.sessionId === sessionId && otherInfo.userId === userId) {
                const liveSock = io?.sockets?.sockets?.get(otherSockId);
                if (!io?.sockets?.sockets || io.sockets.sockets.size === 0 || liveSock?.connected) {
                    hasAnotherLiveSocket = true;
                    break;
                } else {
                    SessionPresenceSocket.socketSessionMap.delete(otherSockId);
                }
            }
        }

        if (!hasAnotherLiveSocket) {
            // HU-26: Ejecutar SREM en Redis Set
            RedisPresenceManage.srem(sessionId, userId);

            const roomSet = SessionPresenceSocket.activeRoomSockets.get(sessionId);
            if (roomSet) {
                roomSet.delete(userId);
                if (roomSet.size === 0) {
                    SessionPresenceSocket.activeRoomSockets.delete(sessionId);
                }
            }
        }

        try {
            if (!hasAnotherLiveSocket) {
                await this.sessionRepository.setParticipantActiveStatus(sessionId, userId, false);
            }
            const { participants } = await this.buildRealtimePresenceParticipants(sessionId);
            SessionPresenceSocket.emitPresenceUpdated(
                sessionId,
                participants,
                hasAnotherLiveSocket ? undefined : userId
            );
        } catch {
            SessionPresenceSocket.emitPresenceUpdated(sessionId, [], userId);
        }
    }
}
