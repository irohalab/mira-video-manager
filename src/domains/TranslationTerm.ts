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

import { RuleValidationError } from './RuleValidationError';

export interface Term {
    source: string;
    target: string;
    scope?: string;
    aliases?: string[];
}

export function termField(value: unknown): string {
    if (typeof value !== 'string' || !value.trim() || value.length > 128 || /[<>{}\x00-\x1f]/.test(value)) {
        throw new RuleValidationError('Term fields must be non-empty plain text of at most 128 characters');
    }
    return value.trim();
}

export function validateTerm(raw: Term): Term {
    const term: Term = { source: termField(raw?.source), target: termField(raw?.target) };
    if (raw.scope !== undefined && raw.scope !== '') {
        term.scope = termField(raw.scope);
    }
    if (raw.aliases !== undefined) {
        if (!Array.isArray(raw.aliases) || raw.aliases.length > 24) {
            throw new RuleValidationError('Invalid term aliases');
        }
        term.aliases = raw.aliases.map(termField);
    }
    return term;
}
