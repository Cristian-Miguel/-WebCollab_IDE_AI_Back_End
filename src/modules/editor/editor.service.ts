import * as Y from 'yjs';
import { ArchivoProyecto } from '@prisma/client';
import { EditorRepository, UpdateProjectFilesData } from './editor.repository';

export const DEFAULT_PERSISTENCE_DEBOUNCE_MS = 5000;

export class EditorService {
    private editorRepository: EditorRepository;
    private static debounceTimers: Map<string, NodeJS.Timeout> = new Map();
    // Guarda de hidratación única por sessionId mientras el Y.Doc viva en memoria RAM
    private static hydrationPromises: Map<string, Promise<Y.Doc>> = new Map();
    private static hydratedSessions: Set<string> = new Set();

    constructor(editorRepository: EditorRepository = new EditorRepository()) {
        this.editorRepository = editorRepository;
    }

    /**
     * Extrae el texto consolidado (HTML, CSS, JavaScript) de los tres textos CRDT
     * estrictamente separados por sesión: ydoc.getText('html'), ydoc.getText('css') y ydoc.getText('javascript').
     */
    public extractYDocContent(doc: Y.Doc): Required<UpdateProjectFilesData> {
        return {
            html: doc.getText('html').toString(),
            css: doc.getText('css').toString(),
            javascript: doc.getText('javascript').toString(),
        };
    }

    /**
     * Hidrata el Y.Doc desde ArchivoProyecto en PostgreSQL ÚNICAMENTE una vez por sessionId
     * mientras el documento viva en memoria RAM, y SOLO inserta en cada Y.Text si yText.length === 0.
     * NUNCA vuelve a inyectar el contenido de PostgreSQL cuando un segundo usuario se conecta,
     * cuando un cliente reconecta o después de ejecutar el guardado automático.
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

                const projectFiles = await this.editorRepository.findBySessionId(sessionId);
                if (projectFiles && !EditorService.hydratedSessions.has(sessionId)) {
                    const htmlText = doc.getText('html');
                    const cssText = doc.getText('css');
                    const jsText = doc.getText('javascript');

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
     * tras haberse desconectado el último cliente y completado el guardado final en PostgreSQL.
     */
    public static releaseSessionHydration(sessionId: string): void {
        EditorService.hydratedSessions.delete(sessionId);
        EditorService.hydrationPromises.delete(sessionId);
    }

    /**
     * Persiste inmediatamente el estado actual consolidado del Y.Doc hacia PostgreSQL (ArchivoProyecto)
     * haciendo únicamente update/upsert desde yText.toString() sin disparar escrituras de vuelta al Y.Doc.
     */
    public async persistYDocState(sessionId: string, doc: Y.Doc): Promise<ArchivoProyecto> {
        this.cancelDebouncedPersistence(sessionId);
        const data = this.extractYDocContent(doc);
        return await this.editorRepository.updateBySessionId(sessionId, data);
    }

    /**
     * Programa una persistencia con debounce (por defecto 5 segundos de inactividad) hacia PostgreSQL.
     * Solo lee yText.toString() y actualiza PostgreSQL sin mutar el Y.Doc.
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
     * Limpia todos los temporizadores de debounce activos y guardas de hidratación.
     */
    public static clearAllDebounceTimers(): void {
        for (const timer of EditorService.debounceTimers.values()) {
            clearTimeout(timer);
        }
        EditorService.debounceTimers.clear();
        EditorService.hydrationPromises.clear();
        EditorService.hydratedSessions.clear();
    }
}
