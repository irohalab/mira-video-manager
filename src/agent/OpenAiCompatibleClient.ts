/*
 * Copyright 2026 IROHA LAB
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { inject, injectable } from 'inversify';
import { TYPES } from '@irohalab/mira-shared';
import { LlmReasoningEffort, LlmWireApi } from '../TYPES';
import { ConfigManager } from '../utils/ConfigManager';
import { LlmApiError } from './LlmApiError';
import {
    LlmChatWithToolsRequest,
    LlmClient,
    LlmGenerateStructuredRequest,
    LlmMessage,
    LlmToolCall,
    LlmTurnResult
} from './LlmClient';

const RETRYABLE_HTTP_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const BASE_BACKOFF_MS = 250;
const MAX_ERROR_BODY_CHARS = 4000;
const OPENAI_REASONING_MODEL_REGEX = /(?:^|\/)(?:gpt-[56]|o[134])(?:[.-]|$)/i;
const GPT6_CHAT_TOOLS_RESTRICTED_REGEX = /(?:^|\/)gpt-6(?:[.-]|$)/i;
const DEEPSEEK_MODEL_REGEX = /deepseek/i;
const DEEPSEEK_REASONER_REGEX = /deepseek-(?:reasoner|r1)/i;

export type FetchLike = typeof fetch;

function isOpenAiReasoningModel(model: string): boolean {
    return OPENAI_REASONING_MODEL_REGEX.test(model || '');
}

function isDeepSeekModel(model: string, apiBaseUrl: string): boolean {
    return DEEPSEEK_MODEL_REGEX.test(model || '') || DEEPSEEK_MODEL_REGEX.test(apiBaseUrl || '');
}

function stripMarkdownJsonFence(raw: string): string {
    const trimmed = raw.trim();
    const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    return match ? match[1].trim() : trimmed;
}

function normalizeMessageContent(content: any): string | null {
    if (content === null || content === undefined) {
        return null;
    }
    if (typeof content === 'string') {
        return content;
    }
    if (Array.isArray(content)) {
        return content
            .map((part) => (typeof part === 'string' ? part : part?.text || ''))
            .join('');
    }
    return String(content);
}

function parseToolCallArguments(rawArgsInput: unknown): { parsedArgs: Record<string, any>; rawArgs: string } {
    const rawArgs = typeof rawArgsInput === 'string'
        ? rawArgsInput
        : JSON.stringify(rawArgsInput ?? {});
    try {
        const parsed = rawArgs ? JSON.parse(rawArgs) : {};
        const parsedArgs = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed
            : { value: parsed };
        return { parsedArgs, rawArgs };
    } catch (err) {
        return {
            parsedArgs: {
                _parseError: (err as Error).message,
                _rawArguments: rawArgs
            },
            rawArgs
        };
    }
}

function extractResponsesText(outputItems: any[], fallbackOutputText?: unknown): string | null {
    const chunks: string[] = [];
    for (const item of outputItems) {
        if (item?.type === 'message') {
            if (typeof item.content === 'string') {
                chunks.push(item.content);
            } else if (Array.isArray(item.content)) {
                for (const part of item.content) {
                    if (typeof part === 'string') {
                        chunks.push(part);
                    } else if ((part?.type === 'output_text' || part?.type === 'text') && typeof part.text === 'string') {
                        chunks.push(part.text);
                    }
                }
            }
        }
    }
    if (chunks.length > 0) {
        return chunks.join('');
    }
    if (typeof fallbackOutputText === 'string' && fallbackOutputText.length > 0) {
        return fallbackOutputText;
    }
    return null;
}

function extractResponsesReasoningSummary(outputItems: any[]): string | undefined {
    const parts: string[] = [];
    for (const item of outputItems) {
        if (item?.type === 'reasoning' && Array.isArray(item.summary)) {
            for (const s of item.summary) {
                if (typeof s === 'string' && s.trim()) {
                    parts.push(s.trim());
                } else if (typeof s?.text === 'string' && s.text.trim()) {
                    parts.push(s.text.trim());
                }
            }
        }
    }
    return parts.length > 0 ? parts.join('\n') : undefined;
}

function sanitizeResponsesOutputForReplay(outputItems: any[]): Record<string, any>[] {
    const hasFollowUpAction = outputItems.some(
        (item) => item?.type === 'message' || item?.type === 'function_call'
    );
    const replayItems: Record<string, any>[] = [];
    for (const item of outputItems) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        if (item.type === 'reasoning') {
            if (hasFollowUpAction && item.encrypted_content) {
                replayItems.push({
                    type: 'reasoning',
                    ...(item.id ? { id: item.id } : {}),
                    summary: Array.isArray(item.summary) ? item.summary : [],
                    encrypted_content: item.encrypted_content
                });
            }
        } else if (item.type === 'message') {
            replayItems.push({
                type: 'message',
                role: item.role || 'assistant',
                content: item.content ?? ''
            });
        } else if (item.type === 'function_call') {
            replayItems.push({
                type: 'function_call',
                ...(item.id ? { id: item.id } : {}),
                call_id: item.call_id || item.id,
                name: item.name || '',
                arguments: typeof item.arguments === 'string'
                    ? item.arguments
                    : JSON.stringify(item.arguments ?? {})
            });
        }
    }
    return replayItems;
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return Promise.reject(signal.reason || new Error('Aborted'));
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason || new Error('Aborted'));
        };
        const timer = setTimeout(() => {
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
            resolve();
        }, ms);
        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }
    });
}

@injectable()
export class OpenAiCompatibleClient implements LlmClient {
    public fetchFn: FetchLike = fetch;

    constructor(@inject(TYPES.ConfigManager) private _configManager: ConfigManager) {
    }

    public async chatWithTools(request: LlmChatWithToolsRequest): Promise<LlmTurnResult> {
        const cfg = this._configManager.llmConfig();
        const model = request.model || cfg.planningModel;
        const wireApi = this.resolveWireApi(model, cfg.wireApi);
        if (wireApi === 'responses') {
            return this.chatWithToolsViaResponses(model, request);
        }
        return this.chatWithToolsViaChatCompletions(model, request);
    }

    public async generateStructured<T>(request: LlmGenerateStructuredRequest): Promise<T> {
        const cfg = this._configManager.llmConfig();
        const model = request.model || cfg.translationModel || cfg.planningModel;
        const wireApi = this.resolveWireApi(model, cfg.wireApi);
        if (wireApi === 'responses') {
            return this.generateStructuredViaResponses<T>(model, request);
        }
        return this.generateStructuredViaChatCompletions<T>(model, request);
    }

    private resolveWireApi(model: string, configured?: LlmWireApi): 'responses' | 'chat_completions' {
        if (configured === 'responses' || configured === 'chat_completions') {
            return configured;
        }
        return isOpenAiReasoningModel(model) ? 'responses' : 'chat_completions';
    }

    private async chatWithToolsViaResponses(
        model: string,
        request: LlmChatWithToolsRequest
    ): Promise<LlmTurnResult> {
        const cfg = this._configManager.llmConfig();
        const body: Record<string, any> = {
            model,
            instructions: request.systemPrompt,
            input: this.serializeResponsesInput(request.messages),
            store: false
        };

        this.applyResponsesSamplingAndReasoning(body, model, request.temperature, request.reasoningEffort ?? cfg.reasoningEffort);

        if (request.tools && request.tools.length > 0) {
            body.tools = request.tools.map((t) => ({
                type: 'function',
                name: t.name,
                description: t.description,
                parameters: t.parameters,
                strict: t.strict ?? false
            }));
            body.tool_choice = 'auto';
        }

        const data = await this.postJson('responses', body, request.signal);
        if (data?.error) {
            throw new LlmApiError(
                `LLM error: ${data.error.message || JSON.stringify(data.error)}`,
                undefined,
                false,
                JSON.stringify(data)
            );
        }
        if (!Array.isArray(data?.output)) {
            throw new LlmApiError('LLM response missing output array', undefined, false, JSON.stringify(data));
        }

        const outputItems: any[] = data.output;
        const toolCalls: LlmToolCall[] = outputItems
            .filter((item) => item?.type === 'function_call')
            .map((fc: any, idx: number) => {
                const { parsedArgs, rawArgs } = parseToolCallArguments(fc.arguments);
                return {
                    id: fc.call_id || fc.id || `call_${idx}`,
                    name: fc.name || '',
                    arguments: parsedArgs,
                    rawArguments: rawArgs
                };
            });

        const reasoningSummary = extractResponsesReasoningSummary(outputItems);

        return {
            content: extractResponsesText(outputItems, data.output_text),
            toolCalls,
            finishReason: data.status,
            usage: data.usage ? {
                promptTokens: data.usage.input_tokens,
                completionTokens: data.usage.output_tokens,
                totalTokens: data.usage.total_tokens
            } : undefined,
            ...(reasoningSummary ? { reasoningContent: reasoningSummary } : {}),
            responsesOutputItems: sanitizeResponsesOutputForReplay(outputItems)
        };
    }

    private async generateStructuredViaResponses<T>(
        model: string,
        request: LlmGenerateStructuredRequest
    ): Promise<T> {
        const cfg = this._configManager.llmConfig();
        const body: Record<string, any> = {
            model,
            instructions: request.systemPrompt,
            input: [{ role: 'user', content: request.prompt }],
            store: false,
            text: {
                format: {
                    type: 'json_schema',
                    name: 'structured_output',
                    strict: true,
                    schema: request.jsonSchema
                }
            }
        };

        this.applyResponsesSamplingAndReasoning(body, model, request.temperature, request.reasoningEffort ?? cfg.reasoningEffort);

        const data = await this.postJson('responses', body, request.signal);
        if (data?.usage) {
            request.onUsage?.({
                promptTokens: data.usage.input_tokens,
                completionTokens: data.usage.output_tokens,
                totalTokens: data.usage.total_tokens
            });
        }
        const outputItems: any[] = Array.isArray(data?.output) ? data.output : [];
        if (data?.error || data?.status === 'incomplete' ||
            outputItems.some(item => Array.isArray(item?.content) && item.content.some(part => part?.type === 'refusal'))) {
            throw new LlmApiError('Incomplete structured response', undefined, false);
        }
        const content = extractResponsesText(outputItems, data?.output_text);
        if (!content) {
            throw new LlmApiError('LLM structured response returned empty content', undefined, false, JSON.stringify(data));
        }

        try {
            return JSON.parse(stripMarkdownJsonFence(content)) as T;
        } catch (err) {
            throw new LlmApiError(
                `Failed to parse structured JSON output: ${(err as Error).message}`,
                undefined,
                false,
                content
            );
        }
    }

    private applyResponsesSamplingAndReasoning(
        body: Record<string, any>,
        model: string,
        temperature: number | undefined,
        configuredEffort: LlmReasoningEffort | undefined
    ): void {
        const reasoningModel = isOpenAiReasoningModel(model);
        const effort: LlmReasoningEffort | undefined = configuredEffort ?? (reasoningModel ? 'low' : undefined);
        if (effort && effort !== 'none') {
            body.reasoning = { effort };
            body.include = ['reasoning.encrypted_content'];
        } else {
            if (effort === 'none') {
                body.reasoning = { effort: 'none' };
            }
            if (!reasoningModel || effort === 'none') {
                body.temperature = temperature ?? 0;
            }
        }
    }

    private serializeResponsesInput(messages: LlmMessage[]): Record<string, any>[] {
        const items: Record<string, any>[] = [];
        for (const msg of messages) {
            if (msg.role === 'tool') {
                items.push({
                    type: 'function_call_output',
                    call_id: msg.toolCallId,
                    output: msg.content ?? ''
                });
            } else if (msg.role === 'assistant') {
                if (msg.responsesOutputItems && msg.responsesOutputItems.length > 0) {
                    for (const outItem of msg.responsesOutputItems) {
                        items.push(outItem);
                    }
                } else {
                    if (msg.content !== null && msg.content !== undefined && msg.content !== '') {
                        items.push({
                            role: 'assistant',
                            content: msg.content
                        });
                    }
                    if (msg.toolCalls && msg.toolCalls.length > 0) {
                        for (const tc of msg.toolCalls) {
                            items.push({
                                type: 'function_call',
                                call_id: tc.id,
                                name: tc.name,
                                arguments: tc.rawArguments ?? JSON.stringify(tc.arguments ?? {})
                            });
                        }
                    }
                }
            } else {
                items.push({
                    role: msg.role,
                    content: msg.content ?? ''
                });
            }
        }
        return items;
    }

    private async chatWithToolsViaChatCompletions(
        model: string,
        request: LlmChatWithToolsRequest
    ): Promise<LlmTurnResult> {
        const cfg = this._configManager.llmConfig();
        const openAiMessages = [
            { role: 'system', content: request.systemPrompt },
            ...request.messages.map((m) => this.serializeChatCompletionMessage(m))
        ];

        const body: Record<string, any> = {
            model,
            messages: openAiMessages
        };

        const hasTools = Boolean(request.tools && request.tools.length > 0);
        this.applyChatCompletionSamplingAndReasoning(
            body,
            model,
            request.temperature,
            request.reasoningEffort ?? cfg.reasoningEffort,
            hasTools
        );

        if (hasTools) {
            body.tools = request.tools.map((t) => ({
                type: 'function',
                function: {
                    name: t.name,
                    description: t.description,
                    parameters: t.parameters
                }
            }));
            body.tool_choice = 'auto';
        }

        const data = await this.postJson('chat/completions', body, request.signal);
        const choice = data?.choices?.[0];
        if (!choice || !choice.message) {
            throw new LlmApiError('LLM response missing choices[0].message', undefined, false, JSON.stringify(data));
        }

        const rawToolCalls = Array.isArray(choice.message.tool_calls) ? choice.message.tool_calls : [];
        const toolCalls: LlmToolCall[] = rawToolCalls.map((tc: any, idx: number) => {
            const { parsedArgs, rawArgs } = parseToolCallArguments(tc?.function?.arguments);
            return {
                id: tc?.id || `call_${idx}`,
                name: tc?.function?.name || '',
                arguments: parsedArgs,
                rawArguments: rawArgs
            };
        });

        const reasoningContent = typeof choice.message.reasoning_content === 'string'
            ? choice.message.reasoning_content
            : undefined;

        return {
            content: normalizeMessageContent(choice.message.content),
            toolCalls,
            finishReason: choice.finish_reason,
            usage: data?.usage ? {
                promptTokens: data.usage.prompt_tokens,
                completionTokens: data.usage.completion_tokens,
                totalTokens: data.usage.total_tokens
            } : undefined,
            ...(reasoningContent !== undefined ? { reasoningContent } : {})
        };
    }

    private async generateStructuredViaChatCompletions<T>(
        model: string,
        request: LlmGenerateStructuredRequest
    ): Promise<T> {
        const cfg = this._configManager.llmConfig();
        const useDeepSeekJsonObject = isDeepSeekModel(model, cfg.apiBaseUrl);
        const schemaInstruction = request.schemaInstruction ?? 'Respond ONLY with a valid JSON object matching this JSON Schema:';
        const systemContent = useDeepSeekJsonObject
            ? `${request.systemPrompt}\n\n${schemaInstruction}\n${JSON.stringify(request.jsonSchema)}`
            : request.systemPrompt;

        const body: Record<string, any> = {
            model,
            messages: [
                { role: 'system', content: systemContent },
                { role: 'user', content: request.prompt }
            ],
            response_format: useDeepSeekJsonObject
                ? { type: 'json_object' }
                : {
                    type: 'json_schema',
                    json_schema: {
                        name: 'structured_output',
                        strict: true,
                        schema: request.jsonSchema
                    }
                }
        };

        this.applyChatCompletionSamplingAndReasoning(
            body,
            model,
            request.temperature,
            request.reasoningEffort ?? cfg.reasoningEffort,
            false
        );

        const data = await this.postJson('chat/completions', body, request.signal);
        if (data?.usage) {
            request.onUsage?.({
                promptTokens: data.usage.prompt_tokens,
                completionTokens: data.usage.completion_tokens,
                totalTokens: data.usage.total_tokens
            });
        }
        if (data?.error || data?.choices?.[0]?.message?.refusal ||
            ['length', 'content_filter'].includes(data?.choices?.[0]?.finish_reason)) {
            throw new LlmApiError('Incomplete structured response', undefined, false);
        }
        const content = normalizeMessageContent(data?.choices?.[0]?.message?.content);
        if (!content) {
            throw new LlmApiError('LLM structured response returned empty content', undefined, false, JSON.stringify(data));
        }

        try {
            return JSON.parse(stripMarkdownJsonFence(content)) as T;
        } catch (err) {
            throw new LlmApiError(
                `Failed to parse structured JSON output: ${(err as Error).message}`,
                undefined,
                false,
                content
            );
        }
    }

    private applyChatCompletionSamplingAndReasoning(
        body: Record<string, any>,
        model: string,
        temperature: number | undefined,
        configuredEffort: LlmReasoningEffort | undefined,
        hasTools: boolean
    ): void {
        if (isOpenAiReasoningModel(model)) {
            // GPT-6 Luna/Sol only support function calling on /chat/completions when reasoning_effort="none".
            const effort: LlmReasoningEffort | undefined = configuredEffort
                ?? (hasTools && GPT6_CHAT_TOOLS_RESTRICTED_REGEX.test(model) ? 'none' : undefined);
            if (effort) {
                body.reasoning_effort = effort;
            }
            if (effort === 'none') {
                body.temperature = temperature ?? 0;
            }
            return;
        }

        if (configuredEffort && configuredEffort !== 'none') {
            body.reasoning_effort = configuredEffort;
        }
        if (!DEEPSEEK_REASONER_REGEX.test(model || '')) {
            body.temperature = temperature ?? 0;
        }
    }

    private serializeChatCompletionMessage(msg: LlmMessage): Record<string, any> {
        if (msg.role === 'tool') {
            return {
                role: 'tool',
                tool_call_id: msg.toolCallId,
                content: msg.content ?? ''
            };
        }
        if (msg.role === 'assistant') {
            const serialized: Record<string, any> = {
                role: 'assistant',
                content: msg.toolCalls && msg.toolCalls.length > 0
                    ? (msg.content ?? null)
                    : (msg.content ?? '')
            };
            if (msg.reasoningContent !== undefined && msg.reasoningContent !== null) {
                serialized.reasoning_content = msg.reasoningContent;
            }
            if (msg.toolCalls && msg.toolCalls.length > 0) {
                serialized.tool_calls = msg.toolCalls.map((tc) => ({
                    id: tc.id,
                    type: 'function',
                    function: {
                        name: tc.name,
                        arguments: tc.rawArguments ?? JSON.stringify(tc.arguments ?? {})
                    }
                }));
            }
            return serialized;
        }
        return {
            role: msg.role,
            content: msg.content ?? ''
        };
    }

    private resolveEndpointAndHeaders(routePath: 'responses' | 'chat/completions'): {
        endpoint: string;
        headers: Record<string, string>;
    } {
        const cfg = this._configManager.llmConfig();
        if (!cfg.apiBaseUrl) {
            throw new LlmApiError('LLM apiBaseUrl is not configured', undefined, false);
        }

        const headers: Record<string, string> = {
            'Content-Type': 'application/json'
        };

        let endpoint: string;
        try {
            const parsedUrl = new URL(cfg.apiBaseUrl);
            let pathname = parsedUrl.pathname
                .replace(/\/+$/, '')
                .replace(/\/(?:chat\/completions|responses)$/i, '');
            const hostLower = parsedUrl.hostname.toLowerCase();
            if (pathname === '' && (hostLower.endsWith('.openai.azure.com') || hostLower.endsWith('.cognitiveservices.azure.com'))) {
                pathname = '/openai/v1';
            }
            parsedUrl.pathname = `${pathname}/${routePath}`;
            endpoint = parsedUrl.toString();

            if (cfg.apiKey) {
                headers.Authorization = `Bearer ${cfg.apiKey}`;
                if (hostLower.endsWith('.azure.com')) {
                    headers['api-key'] = cfg.apiKey;
                }
            }
        } catch {
            const base = cfg.apiBaseUrl
                .replace(/\/+$/, '')
                .replace(/\/(?:chat\/completions|responses)$/i, '');
            endpoint = `${base}/${routePath}`;
            if (cfg.apiKey) {
                headers.Authorization = `Bearer ${cfg.apiKey}`;
            }
        }

        return { endpoint, headers };
    }

    private async postJson(
        routePath: 'responses' | 'chat/completions',
        body: Record<string, any>,
        callerSignal?: AbortSignal
    ): Promise<any> {
        const cfg = this._configManager.llmConfig();
        const { endpoint, headers } = this.resolveEndpointAndHeaders(routePath);

        const maxAttempts = Math.max(1, (cfg.maxRetries ?? 2) + 1);
        let lastError: unknown;

        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            if (callerSignal?.aborted) {
                throw callerSignal.reason || new Error('LLM request aborted');
            }

            const perReqController = new AbortController();
            const timeoutId = setTimeout(
                () => perReqController.abort(new Error(`LLM HTTP request timed out after ${cfg.requestTimeoutMs}ms`)),
                cfg.requestTimeoutMs || 30000
            );
            const combinedSignal = callerSignal
                ? AbortSignal.any([callerSignal, perReqController.signal])
                : perReqController.signal;

            try {
                const response = await this.fetchFn(endpoint, {
                    method: 'POST',
                    headers,
                    redirect: 'error',
                    body: JSON.stringify(body),
                    signal: combinedSignal
                });

                const rawText = await response.text();
                if (!response.ok) {
                    const retryable = RETRYABLE_HTTP_STATUS.has(response.status);
                    const apiErr = new LlmApiError(
                        `LLM HTTP ${response.status}: ${rawText.slice(0, MAX_ERROR_BODY_CHARS)}`,
                        response.status,
                        retryable,
                        rawText
                    );
                    if (retryable && attempt + 1 < maxAttempts) {
                        lastError = apiErr;
                        await abortableDelay(BASE_BACKOFF_MS * Math.pow(2, attempt), callerSignal);
                        continue;
                    }
                    throw apiErr;
                }

                try {
                    return JSON.parse(rawText);
                } catch (parseErr) {
                    throw new LlmApiError(
                        `LLM returned invalid JSON: ${(parseErr as Error).message}`,
                        response.status,
                        false,
                        rawText
                    );
                }
            } catch (err) {
                if (callerSignal?.aborted) {
                    throw callerSignal.reason || err;
                }
                if (err instanceof LlmApiError) {
                    throw err;
                }
                lastError = err;
                if (attempt + 1 < maxAttempts) {
                    await abortableDelay(BASE_BACKOFF_MS * Math.pow(2, attempt), callerSignal);
                    continue;
                }
                throw new LlmApiError(
                    `LLM network/request failure: ${(err as Error)?.message || String(err)}`,
                    undefined,
                    true
                );
            } finally {
                clearTimeout(timeoutId);
            }
        }

        throw lastError instanceof Error ? lastError : new LlmApiError('LLM request failed', undefined, false);
    }
}
