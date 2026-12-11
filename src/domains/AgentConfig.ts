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

import { AgentConfigValidationError } from './AgentConfigValidationError';

export interface AgentConfig {
    /**
     * Natural-language conversion instructions or release-specific notes.
     */
    requirement?: string;
    /**
     * Optional target subtitle language override (e.g. 'zh-Hans', 'zh-Hant', 'ja', 'en').
     * When omitted, defaults to Chinese with Simplified Chinese > Traditional Chinese priority.
     */
    targetSubtitleLanguage?: string;
    /**
     * When true, 0-subtitle files also fail planning with MISSING_REQUIRED_STREAM if no subtitle stream/file exists.
     */
    subtitleRequired?: boolean;
    /**
     * Preferred audio language tag (e.g. 'ja', 'jpn', 'zh').
     */
    preferredAudioLanguage?: string;
    /**
     * Reserved for Phase 2 AI subtitle translation; false by default in Phase 1.
     */
    allowAiTranslation?: boolean;
}

export function validateAndNormalizeAgentConfig(raw: unknown): AgentConfig {
    if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new AgentConfigValidationError('agentConfig must be a non-null JSON object when useAgent is true');
    }
    const input = raw as Record<string, unknown>;
    const normalized: AgentConfig = {};

    if (input.requirement !== undefined && input.requirement !== null) {
        if (typeof input.requirement !== 'string') {
            throw new AgentConfigValidationError('agentConfig.requirement must be a string');
        }
        const trimmed = input.requirement.trim();
        if (trimmed.length > 4000) {
            throw new AgentConfigValidationError('agentConfig.requirement must be at most 4000 characters');
        }
        if (trimmed.length > 0) {
            normalized.requirement = trimmed;
        }
    }

    if (input.targetSubtitleLanguage !== undefined && input.targetSubtitleLanguage !== null) {
        if (typeof input.targetSubtitleLanguage !== 'string') {
            throw new AgentConfigValidationError('agentConfig.targetSubtitleLanguage must be a string');
        }
        const trimmed = input.targetSubtitleLanguage.trim();
        if (trimmed.length > 64) {
            throw new AgentConfigValidationError('agentConfig.targetSubtitleLanguage must be at most 64 characters');
        }
        if (trimmed.length > 0) {
            normalized.targetSubtitleLanguage = trimmed;
        }
    }

    if (input.subtitleRequired !== undefined && input.subtitleRequired !== null) {
        if (typeof input.subtitleRequired !== 'boolean') {
            throw new AgentConfigValidationError('agentConfig.subtitleRequired must be a boolean');
        }
        normalized.subtitleRequired = input.subtitleRequired;
    }

    if (input.preferredAudioLanguage !== undefined && input.preferredAudioLanguage !== null) {
        if (typeof input.preferredAudioLanguage !== 'string') {
            throw new AgentConfigValidationError('agentConfig.preferredAudioLanguage must be a string');
        }
        const trimmed = input.preferredAudioLanguage.trim();
        if (trimmed.length > 64) {
            throw new AgentConfigValidationError('agentConfig.preferredAudioLanguage must be at most 64 characters');
        }
        if (trimmed.length > 0) {
            normalized.preferredAudioLanguage = trimmed;
        }
    }

    if (input.allowAiTranslation !== undefined && input.allowAiTranslation !== null) {
        if (typeof input.allowAiTranslation !== 'boolean') {
            throw new AgentConfigValidationError('agentConfig.allowAiTranslation must be a boolean');
        }
        normalized.allowAiTranslation = input.allowAiTranslation;
    }

    return normalized;
}
