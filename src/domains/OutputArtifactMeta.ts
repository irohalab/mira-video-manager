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

export type OutputArtifactKind = 'video' | 'subtitle';
export type OutputArtifactOrigin = 'source' | 'ai';
export type OutputArtifactFormat = 'mp4' | 'vtt' | 'srt' | 'ass' | 'ssa';

export interface OutputArtifactMeta {
    kind: OutputArtifactKind;
    language?: string;
    origin?: OutputArtifactOrigin;
    format?: OutputArtifactFormat;
    clientPlayable?: boolean;
    model?: string;
}
