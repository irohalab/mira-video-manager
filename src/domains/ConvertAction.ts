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

import { Action } from "./Action";
import { ActionType } from './ActionType';

export type ConvertInputRole = 'video' | 'audio' | 'subtitle' | 'fonts';

/**
 * ConvertAction takes output from upstream actions and convert the file defined with profile.
 * This action cannot be input action(entry stream)
 */
export class ConvertAction extends Action {
    public profile: string;
    public profileExtraData: any;
    public type = ActionType.Convert;
    /**
     * Explicit mapping from role ('video' | 'audio' | 'subtitle' | 'fonts') to upstream action.id.
     * Falls back to legacy extractorId/actionType inference when omitted.
     */
    public inputBindings?: { [role in ConvertInputRole]?: string };
    /**
     * force ffmpeg to use the font in subtitles filter as default style, it will add force_style='Fontname={forceFontName}'
     * If this will is null or empty, then force_style will not be added.
     */
    public forceFontName: string;
    // below properties will not be serialized.
    public videoFilePath?: string;
    public audioFilePath?: string;
    public subtitlePath?: string;
    public fontsDirPath?: string;
}