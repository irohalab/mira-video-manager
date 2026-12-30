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

import pino from 'pino';
import { ActionMap } from '../domains/ActionMap';
import { JobMessage } from '../domains/JobMessage';
import { LlmUsage } from './LlmClient';

export type PlanningAbortCode =
    | 'CORRUPT_OR_UNPROBABLE_MEDIA'
    | 'MISSING_REQUIRED_STREAM'
    | 'EPISODE_MISMATCH_IN_ARCHIVE'
    | 'UNSUPPORTED_MEDIA_CAPABILITY'
    | 'TRANSLATION_CONFIG_ERROR'
    | 'UNSATISFIABLE_REQUIREMENT'
    | 'DRY_RUN_RETRY_LIMIT_EXCEEDED'
    | 'PLANNING_BUDGET_EXCEEDED'
    | 'LLM_API_FAILURE';

export interface AgentToolExecutionRecord {
    toolCallId: string;
    toolName: string;
    arguments: Record<string, any>;
    output?: Record<string, unknown>;
    error?: string;
    durationMs: number;
}

export interface AgentPlanningTurnLog {
    turn: number;
    timestamp: string;
    assistantContent: string | null;
    reasoningSummary?: string | null;
    toolCalls: AgentToolExecutionRecord[];
    usage?: LlmUsage;
}

export interface AgentPlanningLog {
    model: string;
    startedAt: string;
    finishedAt?: string;
    status: 'running' | 'succeeded' | 'aborted' | 'failed';
    initialPrompt: string;
    turns: AgentPlanningTurnLog[];
    totalUsage?: LlmUsage;
    summary?: string;
    abortCode?: PlanningAbortCode;
    errorMessage?: string;
    errorEvidence?: string;
}

export interface AgentLogStartEvent {
    type: 'start';
    timestamp: string;
    model: string;
    initialPrompt: string;
}

export interface AgentLogAssistantTurnEvent {
    type: 'assistant_turn';
    turn: number;
    timestamp: string;
    assistantContent: string | null;
    reasoningSummary?: string | null;
    usage?: LlmUsage;
    totalUsage?: LlmUsage;
    toolCalls: {
        toolCallId: string;
        toolName: string;
        arguments: Record<string, any>;
    }[];
}

export interface AgentLogToolResultEvent {
    type: 'tool_result';
    turn: number;
    timestamp: string;
    toolCallId: string;
    toolName: string;
    durationMs: number;
    output?: Record<string, unknown>;
    error?: string;
}

export interface AgentLogFinishEvent {
    type: 'finish';
    timestamp: string;
    status: 'succeeded' | 'aborted' | 'failed';
    summary?: string;
    totalUsage?: LlmUsage;
    abortCode?: PlanningAbortCode;
    errorMessage?: string;
    errorEvidence?: string;
}

export type AgentLogStreamEvent =
    | AgentLogStartEvent
    | AgentLogAssistantTurnEvent
    | AgentLogToolResultEvent
    | AgentLogFinishEvent;

export interface PlanningLocalFile {
    filename: string;
    localPath: string;
}

export interface PlanningInput {
    jobMessage: JobMessage;
    videoLocalPath: string;
    otherLocalPaths: PlanningLocalFile[];
    logger?: pino.Logger;
    signal?: AbortSignal;
    onStreamEvent?: (event: AgentLogStreamEvent) => Promise<void> | void;
}

export interface PlanningOutput {
    actionMap: ActionMap;
    turnsUsed: number;
    summary?: string;
    trace?: AgentPlanningLog;
}

export interface ConversionPlanningAgent {
    plan(input: PlanningInput): Promise<PlanningOutput>;
}
