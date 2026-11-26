import axios from 'axios';
import { Readable } from 'stream';
import { SugerenciaIA } from '@prisma/client';
import { AIRepository } from './ai.repository';
import { AppException } from '../../core/exception/app_exception';
import { LoggerManage } from '../../core/config/logger';

export type SupportedAILanguage = 'html' | 'css' | 'javascript';
export type AIProviderType = 'ollama' | 'openai' | 'gemini';

export const OLLAMA_DEFAULT_BASE_URL = 'http://host.docker.internal:11434';
export const OLLAMA_DEFAULT_URL = `${OLLAMA_DEFAULT_BASE_URL}/api/generate`;
export const OLLAMA_DEFAULT_MODEL = 'qwen2.5-coder:7b';
export const OLLAMA_DEFAULT_TIMEOUT_MS = 120000;

export interface AISuggestRequestDto {
    contextoCodigo: string;
    lenguaje: SupportedAILanguage;
    promptUsuario?: string;
    sesionId?: string;
}

export interface AISuggestResponseDto extends SugerenciaIA {
    sugerencia: string;
    lenguaje: SupportedAILanguage;
}

export class AIService {
    private aiRepository: AIRepository;

    constructor(aiRepository: AIRepository = new AIRepository()) {
        this.aiRepository = aiRepository;
    }

    /**
     * Construye el prompt estructurado inyectando el lenguaje, promptUsuario y contextoCodigo.
     */
    public buildPrompt(dto: AISuggestRequestDto): string {
        const userInstruction =
            dto.promptUsuario?.trim() ||
            `Optimiza y completa el siguiente código ${dto.lenguaje.toUpperCase()} siguiendo buenas prácticas.`;

        const codeSnippet = dto.contextoCodigo?.trim() || `<!-- Archivo ${dto.lenguaje} vacío -->`;

        return [
            `Eres un asistente experto en desarrollo web (${dto.lenguaje.toUpperCase()}).`,
            `Instrucción del usuario: ${userInstruction}`,
            `Contexto de código actual:\n\`\`\`${dto.lenguaje}\n${codeSnippet}\n\`\`\``,
            `Devuelve únicamente el código ${dto.lenguaje.toUpperCase()} resultante listo para ejecutarse.`,
        ].join('\n\n');
    }

    /**
     * Determina automáticamente el proveedor de IA activo según las variables de entorno.
     */
    public resolveProvider(): AIProviderType {
        if (process.env.OPENAI_API_KEY && process.env.OPENAI_API_KEY.trim().length > 0) {
            return 'openai';
        }
        if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0) {
            return 'gemini';
        }
        return 'ollama';
    }

    /**
     * Extrae el texto generado por Ollama ya sea desde un objeto JSON (`stream: false`),
     * `/api/generate` (`response`), `/api/chat` (`message.content`) o un stream NDJSON.
     */
    private async extractOllamaResponseText(streamOrData: unknown): Promise<string> {
        if (!streamOrData) {
            return '';
        }

        if (typeof streamOrData === 'string') {
            return this.parseNdjsonLines(streamOrData);
        }

        if (streamOrData instanceof Readable || typeof (streamOrData as Readable).on === 'function') {
            const readable = streamOrData as Readable;
            return await new Promise<string>((resolve, reject) => {
                let accumulated = '';
                let buffer = '';

                readable.on('data', (chunk: Buffer | string) => {
                    buffer += chunk.toString('utf8');
                    const lines = buffer.split('\n');
                    buffer = lines.pop() ?? '';

                    for (const line of lines) {
                        accumulated += this.extractChunkText(line);
                    }
                });

                readable.on('end', () => {
                    if (buffer.trim().length > 0) {
                        accumulated += this.extractChunkText(buffer);
                    }
                    resolve(accumulated);
                });

                readable.on('error', (err) => {
                    reject(err);
                });
            });
        }

        if (typeof streamOrData === 'object') {
            const payload = streamOrData as Record<string, any>;
            if (typeof payload.response === 'string') {
                return payload.response;
            }
            if (typeof payload.message?.content === 'string') {
                return payload.message.content;
            }
            if (typeof payload.suggestion === 'string') {
                return payload.suggestion;
            }
            if (typeof payload.sugerencia === 'string') {
                return payload.sugerencia;
            }
            if (Array.isArray(payload.choices) && payload.choices[0]?.message?.content) {
                return String(payload.choices[0].message.content);
            }
        }

        return '';
    }

    private parseNdjsonLines(raw: string): string {
        const lines = raw.split('\n').filter((line) => line.trim().length > 0);
        if (lines.length === 0) {
            return '';
        }

        let result = '';
        let parsedAny = false;

        for (const line of lines) {
            const piece = this.extractChunkText(line);
            if (piece) {
                parsedAny = true;
                result += piece;
            }
        }

        return parsedAny ? result : raw;
    }

    private extractChunkText(line: string): string {
        const trimmed = line.trim().replace(/^data:\s*/, '');
        if (!trimmed || trimmed === '[DONE]') {
            return '';
        }
        try {
            const parsed = JSON.parse(trimmed);
            if (typeof parsed.response === 'string') {
                return parsed.response;
            }
            if (typeof parsed.message?.content === 'string') {
                return parsed.message.content;
            }
            if (parsed.choices?.[0]?.delta?.content) {
                return String(parsed.choices[0].delta.content);
            }
            if (parsed.choices?.[0]?.message?.content) {
                return String(parsed.choices[0].message.content);
            }
        } catch {
            // Ignorar fragmentos JSON incompletos
        }
        return '';
    }

    /**
     * Limpia bloques markdown ```html ... ``` si el modelo envuelve el código en fences,
     * preservando el código limpio listo para el editor.
     */
    private stripCodeFences(rawText: string): string {
        const trimmed = rawText.trim();
        const fenceMatch = trimmed.match(/^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/);
        if (fenceMatch && fenceMatch[1]) {
            return fenceMatch[1].trim();
        }
        return trimmed;
    }

    /**
     * Envía la petición HTTP POST a Ollama usando `process.env.OLLAMA_BASE_URL || 'http://host.docker.internal:11434'`
     * (nunca localhost dentro de Docker), modelo `qwen2.5-coder:7b`, `stream: false` y timeout de `120000` ms.
     */
    private async requestOllamaSuggestion(fullPrompt: string): Promise<string> {
        const baseUrl = (process.env.OLLAMA_BASE_URL || OLLAMA_DEFAULT_BASE_URL).replace(/\/+$/, '');
        const apiUrl = `${baseUrl}/api/generate`;
        const model = process.env.OLLAMA_MODEL || OLLAMA_DEFAULT_MODEL;

        const response = await axios.post(
            apiUrl,
            {
                model,
                prompt: fullPrompt,
                stream: false,
            },
            {
                headers: {
                    'Content-Type': 'application/json',
                },
                timeout: OLLAMA_DEFAULT_TIMEOUT_MS,
            }
        );

        return await this.extractOllamaResponseText(response.data);
    }

    /**
     * Adaptador intercambiable para OpenAI API cuando se detecta OPENAI_API_KEY en el entorno.
     */
    private async requestOpenAISuggestion(fullPrompt: string, apiKey: string): Promise<string> {
        const apiUrl = process.env.OPENAI_API_URL || 'https://api.openai.com/v1/chat/completions';
        const model = process.env.OPENAI_MODEL || 'gpt-4o-mini';

        const response = await axios.post(
            apiUrl,
            {
                model,
                messages: [
                    {
                        role: 'user',
                        content: fullPrompt,
                    },
                ],
                temperature: 0.2,
            },
            {
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${apiKey}`,
                },
                timeout: OLLAMA_DEFAULT_TIMEOUT_MS,
            }
        );

        return (
            response.data?.choices?.[0]?.message?.content ||
            response.data?.response ||
            ''
        );
    }

    /**
     * Adaptador intercambiable para Google Gemini API cuando se detecta GEMINI_API_KEY en el entorno.
     */
    private async requestGeminiSuggestion(fullPrompt: string, apiKey: string): Promise<string> {
        const model = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
        const baseUrl =
            process.env.GEMINI_API_URL ||
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

        const response = await axios.post(
            baseUrl,
            {
                contents: [
                    {
                        parts: [{ text: fullPrompt }],
                    },
                ],
            },
            {
                headers: {
                    'Content-Type': 'application/json',
                    'x-goog-api-key': apiKey,
                },
                timeout: OLLAMA_DEFAULT_TIMEOUT_MS,
            }
        );

        return (
            response.data?.candidates?.[0]?.content?.parts?.[0]?.text ||
            response.data?.response ||
            ''
        );
    }

    /**
     * Solicita sugerencia de código al proveedor de IA configurado (Ollama en host.docker.internal:11434 con qwen2.5-coder:7b),
     * captura errores de Axios/Ollama registrando el detalle completo (`status`, `data`, `message`) con Winston,
     * persiste en SugerenciaIA y devuelve la respuesta al cliente.
     */
    public async generateSuggestion(dto: AISuggestRequestDto, usuarioId: string): Promise<AISuggestResponseDto> {
        if (!usuarioId) {
            throw new AppException('JWT_INVALID');
        }

        const fullPrompt = this.buildPrompt(dto);
        const provider = this.resolveProvider();

        let aiGeneratedText = '';

        try {
            if (provider === 'openai') {
                aiGeneratedText = await this.requestOpenAISuggestion(
                    fullPrompt,
                    process.env.OPENAI_API_KEY!.trim()
                );
            } else if (provider === 'gemini') {
                aiGeneratedText = await this.requestGeminiSuggestion(
                    fullPrompt,
                    process.env.GEMINI_API_KEY!.trim()
                );
            } else {
                aiGeneratedText = await this.requestOllamaSuggestion(fullPrompt);
            }
        } catch (error: unknown) {
            const isAxiosErr = axios.isAxiosError(error);
            const errStatus = isAxiosErr ? error.response?.status : undefined;
            const errData = isAxiosErr ? error.response?.data : undefined;
            const errMessage = error instanceof Error ? error.message : String(error);
            const ollamaBaseUrl = process.env.OLLAMA_BASE_URL || OLLAMA_DEFAULT_BASE_URL;

            LoggerManage.error('Error al comunicarse con el servicio de Inteligencia Artificial (Ollama/API)', {
                provider,
                ollamaBaseUrl,
                model: OLLAMA_DEFAULT_MODEL,
                status: errStatus,
                data: typeof errData === 'object' ? JSON.stringify(errData) : errData,
                message: errMessage,
            });

            const detailMsg =
                (typeof errData === 'object' && errData !== null && 'error' in errData
                    ? String((errData as Record<string, unknown>).error)
                    : undefined) ||
                errMessage ||
                'Error al procesar la sugerencia con el servicio de Inteligencia Artificial.';

            throw new AppException(
                'AI_SERVICE_ERROR',
                {
                    status: errStatus,
                    data: errData,
                    message: errMessage,
                },
                `Error del servicio de IA (${OLLAMA_DEFAULT_MODEL}): ${detailMsg}`
            );
        }

        const cleanedText = this.stripCodeFences(aiGeneratedText);
        if (!cleanedText) {
            LoggerManage.error('El modelo de IA devolvió una respuesta vacía', {
                provider,
                model: OLLAMA_DEFAULT_MODEL,
            });
            throw new AppException(
                'AI_SERVICE_ERROR',
                null,
                `El modelo ${OLLAMA_DEFAULT_MODEL} devolvió una respuesta vacía.`
            );
        }

        const sesionId = await this.aiRepository.resolveSessionId(usuarioId, dto.sesionId);

        const savedRecord = await this.aiRepository.createSuggestion({
            sesionId,
            usuarioId,
            prompt: fullPrompt,
            respuesta: cleanedText,
        });

        return {
            ...savedRecord,
            sugerencia: savedRecord.respuesta,
            lenguaje: dto.lenguaje,
        };
    }
}
