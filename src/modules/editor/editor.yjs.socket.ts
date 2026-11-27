import http from 'http';
import { Duplex } from 'stream';
import { createRequire } from 'module';
import * as Y from 'yjs';
import { SessionRepository, MAX_ACTIVE_PARTICIPANTS } from '../session/session.repository';
import { EditorService, DEFAULT_PERSISTENCE_DEBOUNCE_MS } from './editor.service';
import { JwtManage } from '../../core/config/jwt_manage';

const customRequire = createRequire(__filename);

export const WS_HEARTBEAT_INTERVAL_MS = 20_000; // Heartbeat ping/pong cada 20 segundos
export const YDOC_MEMORY_GRACE_PERIOD_MS = 5 * 60 * 1000; // 5 minutos de periodo de gracia en RAM

interface WsClient {
    readyState: number;
    isAlive?: boolean;
    userId?: string;
    sessionId?: string;
    send(data: Uint8Array | string): void;
    ping?(data?: any, mask?: boolean, cb?: (err: Error) => void): void;
    terminate?(): void;
    close(code?: number, reason?: string): void;
    on(event: string, listener: (...args: any[]) => void): void;
}

interface WsServer {
    handleUpgrade(
        request: http.IncomingMessage,
        socket: Duplex,
        head: Buffer,
        callback: (client: WsClient, request: http.IncomingMessage) => void
    ): void;
    emit(event: string, ...args: any[]): boolean;
}

function createWebSocketServer(): WsServer {
    const socketIoPath = customRequire.resolve('socket.io');
    const engineIoPath = customRequire.resolve('engine.io', { paths: [socketIoPath] });
    const wsPath = customRequire.resolve('ws', { paths: [engineIoPath] });
    const WebSocketPkg = customRequire(wsPath);
    const WebSocketServerClass = WebSocketPkg.WebSocketServer || WebSocketPkg.Server;
    return new WebSocketServerClass({ noServer: true });
}

const yWebsocketPath = customRequire.resolve('y-websocket');
const encoding = customRequire(customRequire.resolve('lib0/encoding', { paths: [yWebsocketPath] }));
const decoding = customRequire(customRequire.resolve('lib0/decoding', { paths: [yWebsocketPath] }));
const syncProtocol = customRequire(customRequire.resolve('y-protocols/sync', { paths: [yWebsocketPath] }));
const awarenessProtocol = customRequire(customRequire.resolve('y-protocols/awareness', { paths: [yWebsocketPath] }));

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;

/**
 * Servidor WebSocket interno en /yjs-ws para sincronización CRDT en tiempo real (< 200ms)
 * compatible con y-websocket (WebsocketProvider) y y-monaco (HU-06-08 y HU-12-14).
 * - Implementa heartbeat WebSocket (ping/pong) cada 20 segundos para que y-websocket no dispare reconexiones a los 30s.
 * - Mantiene cada Y.Doc en memoria con un periodo de gracia de 5 minutos después de desconectarse el último cliente
 *   antes de liberarlo de RAM, conservando el guardado en PostgreSQL y Redis por debounce de 5 segundos y al desconectar el último cliente.
 * - Persiste y restaura el estado binario CRDT en Redis (`yjs:state:<sessionId>`) para evitar rehidrataciones desde texto plano.
 * - Valida que el usuario sea propietario o tenga membresía activa en `ParticipanteSesion`, y permite cerrar su conexión al ser expulsado o salir.
 */
export class EditorYjsSocket {
    private wss: WsServer;
    private sessionRepository: SessionRepository;
    private editorService: EditorService;
    private static docs: Map<string, Y.Doc> = new Map();
    private static docInitPromises: Map<string, Promise<Y.Doc>> = new Map();
    private static awarenessMap: Map<string, any> = new Map();
    private static roomConnections: Map<string, Set<WsClient>> = new Map();
    private static docCleanupTimers: Map<string, NodeJS.Timeout> = new Map();
    private static clientHeartbeatTimers: Map<WsClient, NodeJS.Timeout> = new Map();

    constructor(
        sessionRepository: SessionRepository = new SessionRepository(),
        editorService: EditorService = new EditorService()
    ) {
        this.sessionRepository = sessionRepository;
        this.editorService = editorService;
        this.wss = createWebSocketServer();
    }

    public static getRoomConnectionCount(sessionId: string): number {
        return EditorYjsSocket.roomConnections.get(sessionId)?.size ?? 0;
    }

    public static getSessionYDoc(sessionId: string): Y.Doc | undefined {
        return EditorYjsSocket.docs.get(sessionId);
    }

    /**
     * Cierra todas las conexiones WebSocket activas en /yjs-ws para un usuario específico en una sesión
     * (invocado cuando el usuario es expulsado o sale voluntariamente de la sesión).
     */
    public static disconnectUserFromSession(sessionId: string, targetUserId: string): void {
        const roomClients = EditorYjsSocket.roomConnections.get(sessionId);
        if (!roomClients) {
            return;
        }

        for (const ws of Array.from(roomClients)) {
            if (ws.userId === targetUserId) {
                EditorYjsSocket.stopClientHeartbeat(ws);
                roomClients.delete(ws);
                try {
                    ws.close(4003, 'FORBIDDEN_NOT_PARTICIPANT');
                } catch {
                    // ignore
                }
            }
        }

        if (roomClients.size === 0) {
            EditorYjsSocket.roomConnections.delete(sessionId);
        }
    }

    /**
     * Cierra todas las conexiones WebSocket activas en /yjs-ws para una sesión completa
     * (invocado cuando el propietario elimina/cierra la sesión).
     */
    public static disconnectAllFromSession(sessionId: string): void {
        const roomClients = EditorYjsSocket.roomConnections.get(sessionId);
        if (!roomClients) {
            return;
        }

        for (const ws of Array.from(roomClients)) {
            EditorYjsSocket.stopClientHeartbeat(ws);
            try {
                ws.close(4004, 'SESSION_CLOSED');
            } catch {
                // ignore
            }
        }

        EditorYjsSocket.roomConnections.delete(sessionId);
    }

    private static cancelDocCleanupTimer(sessionId: string): void {
        const timer = EditorYjsSocket.docCleanupTimers.get(sessionId);
        if (timer) {
            clearTimeout(timer);
            EditorYjsSocket.docCleanupTimers.delete(sessionId);
        }
    }

    private static stopClientHeartbeat(ws: WsClient): void {
        const timer = EditorYjsSocket.clientHeartbeatTimers.get(ws);
        if (timer) {
            clearInterval(timer);
            EditorYjsSocket.clientHeartbeatTimers.delete(ws);
        }
    }

    public static resetState(): void {
        EditorService.clearAllDebounceTimers();
        for (const timer of EditorYjsSocket.docCleanupTimers.values()) {
            clearTimeout(timer);
        }
        EditorYjsSocket.docCleanupTimers.clear();

        for (const timer of EditorYjsSocket.clientHeartbeatTimers.values()) {
            clearInterval(timer);
        }
        EditorYjsSocket.clientHeartbeatTimers.clear();

        for (const doc of EditorYjsSocket.docs.values()) {
            doc.destroy();
        }
        EditorYjsSocket.docs.clear();
        EditorYjsSocket.docInitPromises.clear();
        EditorYjsSocket.awarenessMap.clear();
        EditorYjsSocket.roomConnections.clear();
    }

    /**
     * Obtiene el Y.Doc en memoria para la sesión o lo inicializa e hidrata (primero desde Redis binario,
     * o una única vez desde PostgreSQL si no existe en Redis) utilizando una promesa compartida por sessionId.
     */
    private async getOrInitializeSessionDoc(sessionId: string): Promise<Y.Doc> {
        // Si el documento estaba en periodo de gracia de 5 minutos, cancelar su liberación de RAM
        EditorYjsSocket.cancelDocCleanupTimer(sessionId);

        const existingDoc = EditorYjsSocket.docs.get(sessionId);
        const pendingInit = EditorYjsSocket.docInitPromises.get(sessionId);

        if (pendingInit) {
            return await pendingInit;
        }

        if (existingDoc) {
            return existingDoc;
        }

        const initPromise = (async () => {
            const doc = new Y.Doc();
            EditorYjsSocket.docs.set(sessionId, doc);

            // Hidrata primero desde estado binario en Redis (`yjs:state:<sessionId>`), o desde ArchivoProyecto una única vez
            await this.editorService.initializeYDocForSession(sessionId, doc);

            const awareness = new awarenessProtocol.Awareness(doc);
            EditorYjsSocket.awarenessMap.set(sessionId, awareness);

            doc.on('update', (update: Uint8Array, origin: unknown) => {
                // No re-transmitir ni reprogramar debounce durante la hidratación inicial
                if (origin === 'db-initial-hydration' || origin === 'redis-initial-hydration') {
                    return;
                }

                const encoder = encoding.createEncoder();
                encoding.writeVarUint(encoder, MESSAGE_SYNC);
                syncProtocol.writeUpdate(encoder, update);
                const message = encoding.toUint8Array(encoder);

                const roomClients = EditorYjsSocket.roomConnections.get(sessionId);
                if (roomClients) {
                    for (const client of roomClients) {
                        if (client !== origin && client.readyState === 1) {
                            client.send(message);
                        }
                    }
                }

                // Debounce de 5 segundos de inactividad para persistir hacia Redis (binario) y PostgreSQL (texto consolidado)
                this.editorService.scheduleDebouncedPersistence(
                    sessionId,
                    doc,
                    DEFAULT_PERSISTENCE_DEBOUNCE_MS
                );
            });

            return doc;
        })();

        EditorYjsSocket.docInitPromises.set(sessionId, initPromise);
        try {
            return await initPromise;
        } finally {
            EditorYjsSocket.docInitPromises.delete(sessionId);
        }
    }

    /**
     * Registra el listener 'upgrade' en el servidor HTTP para la ruta /yjs-ws.
     */
    public attach(httpServer: http.Server): void {
        httpServer.on('upgrade', async (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
            const rawUrl = req.url || '';
            if (!rawUrl.startsWith('/yjs-ws')) {
                return;
            }

            try {
                const parsedUrl = new URL(rawUrl, `http://${req.headers.host || 'localhost'}`);
                const pathParts = parsedUrl.pathname.replace(/^\/yjs-ws\/?/, '').split('/').filter(Boolean);
                const sessionId = pathParts[0] || parsedUrl.searchParams.get('sessionId') || '';
                const token = parsedUrl.searchParams.get('token') || undefined;
                const queryUserId = parsedUrl.searchParams.get('userId') || undefined;

                if (!sessionId) {
                    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
                    socket.destroy();
                    return;
                }

                let userId = queryUserId;
                if (token) {
                    try {
                        const payload = JwtManage.verifyAccessToken(token);
                        userId = payload.sub;
                    } catch {
                        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
                        socket.destroy();
                        return;
                    }
                }

                const session = await this.sessionRepository.findById(sessionId);
                if (!session || session.estado !== 'ACTIVA') {
                    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
                    socket.destroy();
                    return;
                }

                // Validar membresía: el usuario debe ser el propietario o existir en ParticipanteSesion
                if (!userId) {
                    socket.write('HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\n\r\n{"code":403,"message":"NOT_A_PARTICIPANT"}');
                    socket.destroy();
                    return;
                }

                const isOwner = session.propietarioId === userId;
                const participant = await this.sessionRepository.findParticipant(sessionId, userId);

                if (!isOwner && !participant) {
                    socket.write('HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\n\r\n{"code":403,"message":"NOT_A_PARTICIPANT"}');
                    socket.destroy();
                    return;
                }

                const currentConnections = EditorYjsSocket.roomConnections.get(sessionId) ?? new Set<WsClient>();
                const alreadyConnectedForUser = Array.from(currentConnections).some((c) => c.userId === userId);
                if (currentConnections.size >= MAX_ACTIVE_PARTICIPANTS && !alreadyConnectedForUser) {
                    socket.write('HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\n\r\n{"code":403,"message":"SESSION_FULL"}');
                    socket.destroy();
                    return;
                }

                const activeCountInDb = await this.sessionRepository.countActiveParticipants(sessionId);
                const isAlreadyActive = Boolean(participant?.activo);
                if ((!isAlreadyActive && activeCountInDb >= MAX_ACTIVE_PARTICIPANTS) || activeCountInDb > MAX_ACTIVE_PARTICIPANTS) {
                    socket.write('HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\n\r\n{"code":403,"message":"SESSION_FULL"}');
                    socket.destroy();
                    return;
                }

                this.wss.handleUpgrade(req, socket, head, (ws) => {
                    ws.userId = userId;
                    ws.sessionId = sessionId;
                    void this.handleConnection(ws, sessionId);
                });
            } catch {
                socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n');
                socket.destroy();
            }
        });
    }

    /**
     * Inicia un heartbeat ping/pong cada 20 segundos sobre la conexión WebSocket
     * para evitar que y-websocket o proxies cierren la conexión por inactividad a los 30s.
     */
    private startClientHeartbeat(ws: WsClient): void {
        EditorYjsSocket.stopClientHeartbeat(ws);
        ws.isAlive = true;

        ws.on('pong', () => {
            ws.isAlive = true;
        });

        const heartbeatTimer = setInterval(() => {
            if (ws.readyState !== 1) {
                EditorYjsSocket.stopClientHeartbeat(ws);
                return;
            }

            if (ws.isAlive === false) {
                EditorYjsSocket.stopClientHeartbeat(ws);
                if (typeof ws.terminate === 'function') {
                    ws.terminate();
                } else {
                    ws.close();
                }
                return;
            }

            ws.isAlive = false;
            try {
                if (typeof ws.ping === 'function') {
                    ws.ping();
                }
            } catch {
                // Ignorar error de ping en sockets cerrándose
            }
        }, WS_HEARTBEAT_INTERVAL_MS);

        if (typeof heartbeatTimer.unref === 'function') {
            heartbeatTimer.unref();
        }

        EditorYjsSocket.clientHeartbeatTimers.set(ws, heartbeatTimer);
    }

    /**
     * Programa la liberación del Y.Doc en RAM tras un periodo de gracia de al menos 5 minutos
     * después de que el último cliente se haya desconectado.
     */
    private scheduleYDocMemoryRelease(sessionId: string, doc: Y.Doc): void {
        EditorYjsSocket.cancelDocCleanupTimer(sessionId);

        const cleanupTimer = setTimeout(() => {
            EditorYjsSocket.docCleanupTimers.delete(sessionId);
            const activeClients = EditorYjsSocket.roomConnections.get(sessionId);
            if (!activeClients || activeClients.size === 0) {
                EditorYjsSocket.awarenessMap.delete(sessionId);
                EditorYjsSocket.docs.delete(sessionId);
                EditorService.releaseSessionHydration(sessionId);
                doc.destroy();
            }
        }, YDOC_MEMORY_GRACE_PERIOD_MS);

        if (typeof cleanupTimer.unref === 'function') {
            cleanupTimer.unref();
        }

        EditorYjsSocket.docCleanupTimers.set(sessionId, cleanupTimer);
    }

    private async handleConnection(ws: WsClient, sessionId: string): Promise<void> {
        EditorYjsSocket.cancelDocCleanupTimer(sessionId);
        const doc = await this.getOrInitializeSessionDoc(sessionId);

        // Cancelar nuevamente por si se programó durante la espera asíncrona
        EditorYjsSocket.cancelDocCleanupTimer(sessionId);

        const awareness = EditorYjsSocket.awarenessMap.get(sessionId);
        const clients = EditorYjsSocket.roomConnections.get(sessionId) ?? new Set<WsClient>();
        clients.add(ws);
        EditorYjsSocket.roomConnections.set(sessionId, clients);

        this.startClientHeartbeat(ws);

        // Enviar SyncStep1 inicial según el protocolo estándar de y-websocket
        if (ws.readyState === 1) {
            const encoder = encoding.createEncoder();
            encoding.writeVarUint(encoder, MESSAGE_SYNC);
            syncProtocol.writeSyncStep1(encoder, doc);
            ws.send(encoding.toUint8Array(encoder));

            if (awareness && awareness.getStates().size > 0) {
                const awarenessEncoder = encoding.createEncoder();
                encoding.writeVarUint(awarenessEncoder, MESSAGE_AWARENESS);
                encoding.writeVarUint8Array(
                    awarenessEncoder,
                    awarenessProtocol.encodeAwarenessUpdate(awareness, Array.from(awareness.getStates().keys()))
                );
                ws.send(encoding.toUint8Array(awarenessEncoder));
            }
        }

        ws.on('message', (rawMessage: Buffer | ArrayBuffer | Uint8Array) => {
            ws.isAlive = true;
            try {
                const message = new Uint8Array(
                    rawMessage instanceof ArrayBuffer
                        ? rawMessage
                        : ArrayBuffer.isView(rawMessage)
                        ? rawMessage.buffer.slice(rawMessage.byteOffset, rawMessage.byteOffset + rawMessage.byteLength)
                        : rawMessage
                );

                if (message.byteLength === 0 || !doc) {
                    return;
                }

                const decoder = decoding.createDecoder(message);
                const messageType = decoding.readVarUint(decoder);

                if (messageType === MESSAGE_SYNC) {
                    const encoder = encoding.createEncoder();
                    encoding.writeVarUint(encoder, MESSAGE_SYNC);
                    syncProtocol.readSyncMessage(decoder, encoder, doc, ws);
                    if (encoding.length(encoder) > 1 && ws.readyState === 1) {
                        ws.send(encoding.toUint8Array(encoder));
                    }
                } else if (messageType === MESSAGE_AWARENESS && awareness) {
                    const update = decoding.readVarUint8Array(decoder);
                    awarenessProtocol.applyAwarenessUpdate(awareness, update, ws);

                    const roomClients = EditorYjsSocket.roomConnections.get(sessionId);
                    if (roomClients) {
                        for (const client of roomClients) {
                            if (client !== ws && client.readyState === 1) {
                                client.send(message);
                            }
                        }
                    }
                }
            } catch {
                // Fallback para actualizaciones binarias directas de Yjs
                try {
                    const rawUpdate = new Uint8Array(
                        rawMessage instanceof ArrayBuffer
                            ? rawMessage
                            : ArrayBuffer.isView(rawMessage)
                            ? rawMessage.buffer.slice(rawMessage.byteOffset, rawMessage.byteOffset + rawMessage.byteLength)
                            : rawMessage
                    );
                    if (doc && rawUpdate.byteLength > 0) {
                        Y.applyUpdate(doc, rawUpdate, ws);
                    }
                } catch {
                    // Ignorar tramas inválidas
                }
            }
        });

        ws.on('close', () => {
            EditorYjsSocket.stopClientHeartbeat(ws);

            const roomClients = EditorYjsSocket.roomConnections.get(sessionId);
            if (roomClients) {
                roomClients.delete(ws);
                if (roomClients.size === 0) {
                    EditorYjsSocket.roomConnections.delete(sessionId);
                    const currentDoc = EditorYjsSocket.docs.get(sessionId) || doc;
                    // Guardado inmediato en Redis (binario) y PostgreSQL al desconectarse el último cliente,
                    // manteniendo el Y.Doc en RAM durante un periodo de gracia de 5 minutos antes de liberarlo.
                    if (currentDoc) {
                        this.editorService.cancelDebouncedPersistence(sessionId);
                        void this.editorService
                            .persistYDocState(sessionId, currentDoc)
                            .catch(() => {})
                            .finally(() => {
                                const activeClients = EditorYjsSocket.roomConnections.get(sessionId);
                                if (!activeClients || activeClients.size === 0) {
                                    this.scheduleYDocMemoryRelease(sessionId, currentDoc);
                                }
                            });
                    }
                }
            }
        });
    }
}
