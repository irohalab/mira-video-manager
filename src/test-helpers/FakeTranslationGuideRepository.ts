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

import { TranslationGuide } from '../entity/TranslationGuide';
import { GuideKey, TranslationGuideRepository } from '../repository/TranslationGuideRepository';

export class FakeTranslationGuideRepository extends TranslationGuideRepository {
    private guides = new Map<string, TranslationGuide>();

    protected async load(key: GuideKey, update?: (guide: TranslationGuide) => void): Promise<TranslationGuide> {
        const id = JSON.stringify(key);
        const guide = structuredClone(this.guides.get(id) || new TranslationGuide());
        if (update) {
            update(guide);
            this.guides.set(id, guide);
        }
        return guide;
    }
}
