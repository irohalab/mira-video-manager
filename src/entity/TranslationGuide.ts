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

import { Entity, EntityRepositoryType, JsonType, PrimaryKey, Property } from '@mikro-orm/core';
import { Term } from '../domains/TranslationTerm';
import { TranslationGuideRepository } from '../repository/TranslationGuideRepository';

export interface Suggestion extends Term {
    id: string;
    episodeNo: number;
    cueIds: string[];
}

export interface GuideSnapshot {
    revision: number;
    prompt: string;
    approvedTerms: Term[];
    suggestions: Suggestion[];
}

@Entity({ tableName: 'translation_guide', repository: () => TranslationGuideRepository })
export class TranslationGuide implements GuideSnapshot {
    @PrimaryKey()
    public bangumiId: string;

    @PrimaryKey()
    public language: string;

    @Property({ default: 0 })
    public revision: number = 0;

    @Property({ columnType: 'text', default: '' })
    public prompt: string = '';

    @Property({ type: JsonType, columnType: 'jsonb', defaultRaw: "'[]'" })
    public approvedTerms: Term[] = [];

    @Property({ type: JsonType, columnType: 'jsonb', defaultRaw: "'[]'" })
    public suggestions: Suggestion[] = [];

    @Property({ type: JsonType, columnType: 'jsonb', defaultRaw: "'[]'" })
    public decidedIds: string[] = [];

    [EntityRepositoryType]?: TranslationGuideRepository;
}
