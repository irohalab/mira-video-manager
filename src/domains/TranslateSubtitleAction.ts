/*
 * Copyright 2027 IROHA LAB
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

import { Action } from './Action';
import { ActionType } from './ActionType';

export type ScriptFormat = 'ass' | 'ssa' | 'srt' | 'vtt';
export type TranslationFormat = 'vtt' | 'srt';

export interface ListeningTrack {
    index: number;
    language: string;
    dub: boolean;
    /** Video time corresponding to the start of the demuxed audio. */
    offsetMs: number;
}

export class TranslateSubtitleAction extends Action {
    public type = ActionType.TranslateSubtitle;
    public inputBindings: { subtitle?: string; referenceSubtitle?: string; audio?: string };
    public durationMs: number;
    public audioTrack?: ListeningTrack;
}
