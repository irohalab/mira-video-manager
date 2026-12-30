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

import { LockMode } from '@mikro-orm/core';
import { EntityRepository } from '@mikro-orm/postgresql';
import { createHash } from 'crypto';
import { RuleValidationError } from '../domains/RuleValidationError';
import { GuideConflict } from '../domains/GuideConflict';
import { Term, termField, validateTerm } from '../domains/TranslationTerm';
import { GuideSnapshot, Suggestion, TranslationGuide } from '../entity/TranslationGuide';

export type GuideKey = { bangumiId: string; language: string };
export type TermProposal = { source: string; target: string; scope?: string; cueIds: string[] };

export class TranslationGuideRepository extends EntityRepository<TranslationGuide> {
    public async get(key: GuideKey): Promise<GuideSnapshot> {
        return snapshot(await this.load(key));
    }

    public async edit(key: GuideKey, body: any): Promise<GuideSnapshot> {
        if (!Number.isSafeInteger(body?.revision) || body.revision < 0 ||
            typeof body.prompt !== 'string' || body.prompt.length > 4000 ||
            !Array.isArray(body.approvedTerms) || !Array.isArray(body.decisions) ||
            body.approvedTerms.length > 500 || body.decisions.length > 500) {
            throw new RuleValidationError('Invalid revision, prompt, approvedTerms or decisions');
        }
        const terms: Term[] = body.approvedTerms.map(validateTerm);
        const guide = await this.load(key, current => {
            if (body.revision !== current.revision) {
                throw new GuideConflict('Translation guide has changed; reload before saving');
            }
            const decided = new Set<string>();
            for (const decision of body.decisions) {
                const suggestion = current.suggestions.find(s => s.id === decision?.id);
                if (!suggestion || decided.has(suggestion.id) || !['approve', 'correct', 'reject'].includes(decision.action) ||
                    (decision.target !== undefined && decision.action !== 'correct')) {
                    throw new RuleValidationError('Invalid or duplicate suggestion decision');
                }
                decided.add(suggestion.id);
                if (decision.action !== 'reject') {
                    const { source, scope } = suggestion;
                    const target = decision.action === 'correct' ? decision.target : suggestion.target;
                    const existing = terms.find(t => termKey(t) === termKey(suggestion));
                    if (existing) {
                        existing.target = termField(target);
                    } else {
                        terms.push(validateTerm({ source, target, scope }));
                    }
                }
            }
            const names = new Set<string>();
            for (const term of terms) {
                for (const source of [term.source, ...term.aliases || []]) {
                    const id = termKey({ ...term, source });
                    if (names.has(id) || terms.length > 500) {
                        throw new RuleValidationError('Conflicting approved terms or too many terms');
                    }
                    names.add(id);
                }
            }
            current.approvedTerms = terms;
            current.prompt = body.prompt.trim();
            current.suggestions = current.suggestions.filter(s => !decided.has(s.id));
            current.decidedIds = current.decidedIds.concat([...decided]);
            current.revision++;
        });
        return snapshot(guide);
    }

    public async publish(key: GuideKey, episodeNo: number, proposals: TermProposal[]): Promise<void> {
        if (!Number.isSafeInteger(episodeNo) || episodeNo <= 0 || !proposals.length) {
            return;
        }
        await this.load(key, guide => {
            const entries = new Map(guide.suggestions.map(s => [s.id, s]));
            let changed = false;
            for (const proposal of proposals) {
                const term = validateTerm(proposal);
                const id = createHash('sha256').update(JSON.stringify([termKey(term), term.target])).digest('hex');
                if (guide.decidedIds.includes(id) || entries.get(id)?.episodeNo <= episodeNo ||
                    guide.approvedTerms.some(t => termKey(t) === termKey(term) && t.target === term.target)) {
                    continue;
                }
                entries.set(id, { ...term, id, episodeNo, cueIds: proposal.cueIds });
                changed = true;
            }
            if (changed) {
                guide.suggestions = [...entries.values()].sort((a, b) => b.episodeNo - a.episodeNo).slice(0, 500);
                guide.revision++;
            }
        });
    }

    protected async load(key: GuideKey, update?: (guide: TranslationGuide) => void): Promise<TranslationGuide> {
        if (!update) {
            return (await this.findOne(key)) || new TranslationGuide();
        }
        return this.em.transactional(async em => {
            // The insert also serializes competing first edits of a previously unseen guide.
            await em.createQueryBuilder(TranslationGuide).insert(key).onConflict(['bangumiId', 'language']).ignore().execute();
            const current = await em.findOneOrFail(TranslationGuide, key, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true });
            update(current);
            return current;
        });
    }
}

function snapshot({ revision, prompt, approvedTerms, suggestions }: TranslationGuide): GuideSnapshot {
    return { revision, prompt, approvedTerms, suggestions };
}

export function earlierSuggestions(guide: GuideSnapshot, episodeNo?: number): Suggestion[] {
    return guide.suggestions.filter(s => s.episodeNo > 0 && s.episodeNo < episodeNo);
}

function termKey(term: Term): string {
    return JSON.stringify([term.source, term.scope || '']).normalize('NFKC').toLowerCase();
}
