import * as Y from 'yjs';
import { ArchivoProyecto } from '@prisma/client';
import { EditorRepository, UpdateProjectFilesData } from './editor.repository';

export const DEFAULT_PERSISTENCE_DEBOUNCE_MS = 5000;

export class EditorService {
    private editorRepository: EditorRepository;
    private static debounceTimers: Map<string, NodeJS.Timeout> = new Map();

    constructor(editorRepository: EditorRepository = new EditorRepository()) {
        this.editorRepository = editorRepository;
    }

    /**
     * Extrae el texto consolidado (HTML, CSS, JavaScript) de las estructuras Y.Text del documento Y.Doc.
     */
    public extractYDocContent(doc: Y.Doc): Required<UpdateProjectFilesData> {
        return {
            html: doc.getText('index.html').toString(),
            css: doc.getText('styles.css').toString(),
            javascript: doc.getText('script.js').toString(),
        };
    }

    /**
     * Carga un documento Y.Doc inicializado con el contenido de ArchivoProyecto en BD si existe.
     */
    public async initializeYDocForSession(sessionId: string, doc: Y.Doc): Promise<Y.Doc> {
        const projectFiles = await this.editorRepository.findBySessionId(sessionId);
        if (projectFiles) {
            const htmlText = doc.getText('index.html');
            const cssText = doc.getText('styles.css');
            const jsText = doc.getText('script.js');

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
            });
        }
        return doc;
    }

    /**
     * Persiste inmediatamente el estado actual consolidado de un documento Y.Doc en la tabla ArchivoProyecto.
     * Cancela cualquier timer de debounce pendiente para evitar escrituras duplicadas.
     */
    public async persistYDocState(sessionId: string, doc: Y.Doc): Promise<ArchivoProyecto> {
        this.cancelDebouncedPersistence(sessionId);
        const data = this.extractYDocContent(doc);
        return await this.editorRepository.updateBySessionId(sessionId, data);
    }

    /**
     * Programa una persistencia con debounce (por defecto 5 segundos de inactividad) en PostgreSQL.
     * Si ocurre una nueva modificación antes de cumplirse el tiempo, el temporizador se reinicia.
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
     * Limpia todos los temporizadores de debounce activos (útil para cierre limpio y suites de pruebas).
     */
    public static clearAllDebounceTimers(): void {
        for (const timer of EditorService.debounceTimers.values()) {
            clearTimeout(timer);
        }
        EditorService.debounceTimers.clear();
    }
}
