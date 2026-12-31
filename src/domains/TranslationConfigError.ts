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

// Only fixed, executor-owned messages may bypass translation log redaction.
const messages = {
    archiveBucket: 'Set MIRA_SUBTITLE_ARCHIVE_BUCKET to a valid private S3 bucket name for source subtitles.',
    publicBucket: 'MIRA_SUBTITLE_ARCHIVE_BUCKET must be separate from the public video and image buckets.',
    translationModel: 'Set LLM_TRANSLATION_MODEL or llm.translationModel to a non-empty model name.',
    listenerModel: 'Set LLM_LISTENER_MODEL or remove all listener settings for text-only translation.'
};

export class TranslationConfigError extends Error {
    constructor(setting: keyof typeof messages) {
        super(messages[setting]);
        this.name = 'TranslationConfigError';
    }
}
