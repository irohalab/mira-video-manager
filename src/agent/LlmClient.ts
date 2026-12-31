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

import { LlmReasoningEffort } from '../TYPES';

export interface LlmToolCall {
    id: string;
    name: string;
    arguments: Record<string, any>;
    rawArguments?: string;
}

export type LlmMessageRole = 'user' | 'assistant' | 'tool';

export interface LlmMessage {
    role: LlmMessageRole;
    content: string | null;
    toolCalls?: LlmToolCall[];
    toolCallId?: string;
    name?: string;
    /**
     * Preserves DeepSeek thinking-mode reasoning_content across multi-turn tool calls on /chat/completions.
     */
    reasoningContent?: string | null;
    /**
     * Preserves OpenAI /responses output items (encrypted reasoning + message + function_call) across stateless turns.
     */
    responsesOutputItems?: Record<string, any>[];
}

export interface LlmToolDefinition {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    strict?: boolean;
}

export interface LlmUsage {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
}

export interface LlmTurnResult {
    content: string | null;
    toolCalls: LlmToolCall[];
    finishReason?: string;
    usage?: LlmUsage;
    reasoningContent?: string | null;
    responsesOutputItems?: Record<string, any>[];
}

export interface LlmChatWithToolsRequest {
    model?: string;
    systemPrompt: string;
    messages: LlmMessage[];
    tools: LlmToolDefinition[];
    temperature?: number;
    reasoningEffort?: LlmReasoningEffort;
    signal?: AbortSignal;
}

export interface LlmGenerateStructuredRequest {
    model?: string;
    systemPrompt: string;
    prompt: string;
    jsonSchema: Record<string, unknown>;
    /** Introduces the schema when a provider requires it in the system prompt. */
    schemaInstruction?: string;
    temperature?: number;
    reasoningEffort?: LlmReasoningEffort;
    signal?: AbortSignal;
    onUsage?: (usage: LlmUsage) => void;
}

export interface LlmClient {
    chatWithTools(request: LlmChatWithToolsRequest): Promise<LlmTurnResult>;
    generateStructured<T>(request: LlmGenerateStructuredRequest): Promise<T>;
}

export function stripMarkdownJsonFence(raw: string): string {
    const trimmed = raw.trim();
    const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    return match ? match[1].trim() : trimmed;
}
