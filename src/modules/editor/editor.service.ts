import * as Y from 'yjs';
import { ArchivoProyecto } from '@prisma/client';
import { EditorRepository, UpdateProjectFilesData } from './editor.repository';
import { RedisPresenceManage } from '../../core/config/redis_manage';

export const DEFAULT_PERSISTENCE_DEBOUNCE_MS = 5000;
export const YJS_REDIS_STATE_PREFIX = 'yjs:state:';
export const YJS_REDIS_STATE_TTL_SECONDS = 86400; // 24 horas

export class EditorService {
    private editorRepository: EditorRepository;
    private static debounceTimers: Map<string, NodeJS.Timeout> = new Map();
    // Guarda de hidratación única por sessionId mientras el Y.Doc viva en memoria RAM
    private static hydrationPromises: Map<string, Promise<Y.Doc>> = new Map();
    private static hydratedSessions: Set<string> = new Set();
    // Almacén en memoria de respaldo para el estado binario CRDT (útil cuando Redis no está activo en test/local)
    private static redisBinaryFallback: Map<string, string> = new Map();

    constructor(editorRepository: EditorRepository = new EditorRepository()) {
        this.editorRepository = editorRepository;
    }

    public static getRedisStateKey(sessionId: string): string {
        return `${YJS_REDIS_STATE_PREFIX}${sessionId}`;
    }

    /**
     * Guarda el estado binario CRDT completo (`Y.encodeStateAsUpdate(ydoc)` en base64)
     * en Redis bajo la clave `yjs:state:<sessionId>`.
     */
    public async saveBinaryStateToRedis(sessionId: string, doc: Y.Doc): Promise<string> {
        const key = EditorService.getRedisStateKey(sessionId);
        const base64State = Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64');
        EditorService.redisBinaryFallback.set(key, base64State);

        const client = RedisPresenceManage.getClient();
        if (client) {
            try {
                if (client.status === 'wait') {
                    await client.connect().catch(() => {});
                }
                if (client.status === 'ready') {
                    await client.set(key, base64State, 'EX', YJS_REDIS_STATE_TTL_SECONDS);
                }
            } catch {
                // Fallback seguro en memoria
            }
        }

        return base64State;
    }

    /**
     * Recupera el estado binario CRDT en base64 desde Redis (`yjs:state:<sessionId>`) si existe.
     */
    public async loadBinaryStateFromRedis(sessionId: string): Promise<string | null> {
        const key = EditorService.getRedisStateKey(sessionId);
        const client = RedisPresenceManage.getClient();

        if (client) {
            try {
                if (client.status === 'wait') {
                    await client.connect().catch(() => {});
                }
                if (client.status === 'ready') {
                    const redisData = await client.get(key);
                    if (redisData) {
                        EditorService.redisBinaryFallback.set(key, redisData);
                        return redisData;
                    }
                }
            } catch {
                // Continuar al fallback en memoria
            }
        }

        return EditorService.redisBinaryFallback.get(key) ?? null;
    }

    /**
     * Extrae el texto consolidado (HTML, CSS, JavaScript) de los textos CRDT de la sesión.
     * Soporta tanto las llaves 'html'/'css'/'javascript' como 'index.html'/'styles.css'/'script.js' por compatibilidad con tests.
     */
    public extractYDocContent(doc: Y.Doc): Required<UpdateProjectFilesData> {
        const htmlPrimary = doc.getText('html').toString();
        const cssPrimary = doc.getText('css').toString();
        const jsPrimary = doc.getText('javascript').toString();

        const htmlLegacy = doc.share.has('index.html') ? doc.getText('index.html').toString() : '';
        const cssLegacy = doc.share.has('styles.css') ? doc.getText('styles.css').toString() : '';
        const jsLegacy = doc.share.has('script.js') ? doc.getText('script.js').toString() : '';

        return {
            html: htmlPrimary.length > 0 ? htmlPrimary : htmlLegacy,
            css: cssPrimary.length > 0 ? cssPrimary : cssLegacy,
            javascript: jsPrimary.length > 0 ? jsPrimary : jsLegacy,
        };
    }

    /**
     * Inicializa un Y.Doc nuevo en RAM:
     * a) Primero busca `yjs:state:<sessionId>` en Redis; si existe, aplica `Y.applyUpdate(ydoc, Buffer.from(data, 'base64'))`
     *    (operación idempotente que conserva los clientID y jamás duplica al reconectar).
     * b) Solo si NO existe estado binario en Redis y los tres Y.Text ('html', 'css', 'javascript') están vacíos (length === 0),
     *    carga una única vez desde `ArchivoProyecto` en PostgreSQL y guarda inmediatamente el binario inicial en Redis.
     * c) Garantiza que ninguna reconexión posterior vuelva a ejecutar `yText.insert()` con texto de PostgreSQL.
     */
    public async initializeYDocForSession(sessionId: string, doc: Y.Doc): Promise<Y.Doc> {
        if (EditorService.hydratedSessions.has(sessionId)) {
            return doc;
        }

        const existingPromise = EditorService.hydrationPromises.get(sessionId);
        if (existingPromise) {
            return await existingPromise;
        }

        const hydrationTask = (async () => {
            try {
                if (EditorService.hydratedSessions.has(sessionId)) {
                    return doc;
                }

                // a) Primero buscar estado binario CRDT en Redis (`yjs:state:<sessionId>`)
                const redisBinaryBase64 = await this.loadBinaryStateFromRedis(sessionId);
                if (redisBinaryBase64) {
                    const binaryUpdate = new Uint8Array(Buffer.from(redisBinaryBase64, 'base64'));
                    if (binaryUpdate.byteLength > 0) {
                        Y.applyUpdate(doc, binaryUpdate, 'redis-initial-hydration');
                    }
                    EditorService.hydratedSessions.add(sessionId);
                    return doc;
                }

                // b) Solo si NO existe estado binario en Redis y los tres Y.Text están vacíos (length === 0)
                const htmlText = doc.getText('html');
                const cssText = doc.getText('css');
                const jsText = doc.getText('javascript');

                if (htmlText.length === 0 && cssText.length === 0 && jsText.length === 0) {
                    const projectFiles = await this.editorRepository.findBySessionId(sessionId);
                    if (projectFiles && !EditorService.hydratedSessions.has(sessionId)) {
                        doc.transact(() => {
                            if (htmlText.length === 0 && projectFiles.html) {
                                htmlText.insert(0, projectFiles.html);
                            }
                            if (cssText.length === 0 && projectFiles.css) {
                                cssText.insert(0, projectFiles.css);
                            }
                            if (jsText.length === 0 && projectFiles.javascript) {
                                jsText.insert(0, projectFiles.javascript);
                            }
                        }, 'db-initial-hydration');

                        // Guardar inmediatamente el estado binario inicial en Redis para evitar futuras inserciones desde texto plano
                        await this.saveBinaryStateToRedis(sessionId, doc);
                    }
                }

                EditorService.hydratedSessions.add(sessionId);
                return doc;
            } finally {
                EditorService.hydrationPromises.delete(sessionId);
            }
        })();

        EditorService.hydrationPromises.set(sessionId, hydrationTask);
        return await hydrationTask;
    }

    /**
     * Libera la guarda de hidratación en memoria únicamente cuando el Y.Doc se destruye de la RAM
     * tras expirar el periodo de gracia sin clientes conectados.
     */
    public static releaseSessionHydration(sessionId: string): void {
        EditorService.hydratedSessions.delete(sessionId);
        EditorService.hydrationPromises.delete(sessionId);
    }

    /**
     * Persiste inmediatamente el estado actual consolidado del Y.Doc hacia PostgreSQL (ArchivoProyecto)
     * y persiste también el estado binario CRDT (`yjs:state:<sessionId>`) en Redis.
     */
    public async persistYDocState(sessionId: string, doc: Y.Doc): Promise<ArchivoProyecto> {
        this.cancelDebouncedPersistence(sessionId);
        await this.saveBinaryStateToRedis(sessionId, doc);
        const data = this.extractYDocContent(doc);
        return await this.editorRepository.updateBySessionId(sessionId, data);
    }

    /**
     * Programa una persistencia con debounce (por defecto 5 segundos de inactividad) hacia PostgreSQL y Redis.
     * Solo lee el Y.Doc sin mutarlo.
     */
    public scheduleDebouncedPersistence(
        sessionId: string,
        doc: Y.Doc,
        debounceMs: number = DEFAULT_PERSISTENCE_DEBOUNCE_MS
    ): void {
        this.cancelDebouncedPersistence(sessionId);

        const timer = setTimeout(() => {
            EditorService.debounceTimers.delete(sessionId);
            void this.persistYDocState(sessionId, doc).catch(() => {});
        }, debounceMs);

        if (typeof timer.unref === 'function') {
            timer.unref();
        }

        EditorService.debounceTimers.set(sessionId, timer);
    }

    /**
     * Cancela el temporizador de persistencia diferida activo para una sesión si existe.
     */
    public cancelDebouncedPersistence(sessionId: string): void {
        const existingTimer = EditorService.debounceTimers.get(sessionId);
        if (existingTimer) {
            clearTimeout(existingTimer);
            EditorService.debounceTimers.delete(sessionId);
        }
    }

    /**
     * Limpia todos los temporizadores de debounce activos, guardas de hidratación y caché en memoria.
     */
    public static clearAllDebounceTimers(): void {
        for (const timer of EditorService.debounceTimers.values()) {
            clearTimeout(timer);
        }
        EditorService.debounceTimers.clear();
        EditorService.hydrationPromises.clear();
        EditorService.hydratedSessions.clear();
        EditorService.redisBinaryFallback.clear();
    }
}
