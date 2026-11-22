import axios from 'axios';
import { Readable } from 'stream';
import { SugerenciaIA } from '@prisma/client';
import { AIRepository } from './ai.repository';
import { AppException } from '../../core/exception/app_exception';

export type SupportedAILanguage = 'html' | 'css' | 'javascript';
export type AIProviderType = 'ollama' | 'openai' | 'gemini';

export const OLLAMA_DEFAULT_URL = 'http://localhost:11434/api/generate';
export const OLLAMA_DEFAULT_MODEL = 'qwen2.5-coder:7b';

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

        return [
            `Eres un asistente experto en desarrollo web (${dto.lenguaje.toUpperCase()}).`,
            `Instrucción del usuario: ${userInstruction}`,
            `Contexto de código actual:\n\`\`\`${dto.lenguaje}\n${dto.contextoCodigo}\n\`\`\``,
            `Devuelve únicamente el código ${dto.lenguaje.toUpperCase()} resultante listo para ejecutarse.`,
        ].join('\n\n');
    }

    /**
     * Determina automáticamente el proveedor de IA activo según las variables de entorno.
     * Si se detecta OPENAI_API_KEY o GEMINI_API_KEY, conmuta al proveedor externo correspondiente;
     * de lo contrario, utiliza el servidor local de Ollama.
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
     * Procesa un stream NDJSON o respuesta de Ollama (`http://localhost:11434/api/generate`)
     * concatenando cada fragmento `response` hasta recibir `done: true`.
     */
    private async consumeOllamaStream(streamOrData: unknown): Promise<string> {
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
            if (typeof payload.suggestion === 'string') {
                return payload.suggestion;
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
            if (parsed.choices?.[0]?.delta?.content) {
                return String(parsed.choices[0].delta.content);
            }
            if (parsed.choices?.[0]?.message?.content) {
                return String(parsed.choices[0].message.content);
            }
        } catch {
            // Ignorar fragmentos JSON incompletos en el stream
        }
        return '';
    }

    /**
     * Envía una petición HTTP POST al servidor local de Ollama (`http://localhost:11434/api/generate`)
     * utilizando el modelo `qwen2.5-coder:7b` y procesando el stream de respuesta.
     */
    private async requestOllamaSuggestion(fullPrompt: string): Promise<string> {
        const apiUrl = process.env.OLLAMA_API_URL || process.env.AI_API_URL || OLLAMA_DEFAULT_URL;
        const model = process.env.OLLAMA_MODEL || process.env.AI_MODEL || OLLAMA_DEFAULT_MODEL;

        const response = await axios.post(
            apiUrl,
            {
                model,
                prompt: fullPrompt,
                stream: true,
            },
            {
                headers: {
                    'Content-Type': 'application/json',
                },
                responseType: 'stream',
                timeout: Number(process.env.AI_REQUEST_TIMEOUT_MS || 30000),
            }
        );

        return await this.consumeOllamaStream(response.data);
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
                timeout: Number(process.env.AI_REQUEST_TIMEOUT_MS || 30000),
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
                timeout: Number(process.env.AI_REQUEST_TIMEOUT_MS || 30000),
            }
        );

        return (
            response.data?.candidates?.[0]?.content?.parts?.[0]?.text ||
            response.data?.response ||
            ''
        );
    }

    /**
     * Solicita sugerencia de código al proveedor de IA configurado (por defecto Ollama local con `qwen2.5-coder:7b`,
     * o intercambiable dinámicamente si existe OPENAI_API_KEY o GEMINI_API_KEY en el entorno),
     * procesa el stream de respuesta, persiste en SugerenciaIA y lo envía de regreso al frontend.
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
        } catch {
            throw new AppException('AI_SERVICE_ERROR');
        }

        const cleanedText = aiGeneratedText.trim();
        if (!cleanedText) {
            throw new AppException('AI_SERVICE_ERROR');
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
