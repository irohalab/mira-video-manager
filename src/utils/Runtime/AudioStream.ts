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

import { AudioStreamInfo } from '../../domains/Media/StreamInfo';

/**
 * AAC profiles universally supported across 2026 desktop & mobile HTML5 <video> players
 * (Chrome, Safari/iOS, Firefox, Edge, Android MediaCodec).
 * Excludes xHE-AAC/USAC (unsupported in Firefox/Chromium Linux), AAC-LD/ELD (conferencing only),
 * and legacy Main/SSR/LTP profiles.
 */
const PLAYABLE_AAC_PROFILES: ReadonlySet<string> = new Set([
    'lc',
    'he-aac',
    'he-aacv2'
]);

/**
 * Standard MPEG-4 audio sample rates universally decoded on web & mobile hardware decoders (<= 48 kHz).
 */
const PLAYABLE_SAMPLE_RATES: ReadonlySet<number> = new Set([
    8000,
    11025,
    12000,
    16000,
    22050,
    24000,
    32000,
    44100,
    48000
]);

export class AudioStream {
    constructor(private _info: AudioStreamInfo | null) {
    }

    public isPlayable(): boolean {
        if (!this._info || this._info.codec_name !== 'aac') {
            return false;
        }

        if (this._info.profile !== undefined && this._info.profile !== null && this._info.profile !== '') {
            if (!PLAYABLE_AAC_PROFILES.has(this._info.profile.trim().toLowerCase())) {
                return false;
            }
        }

        if (this._info.channels !== undefined && this._info.channels !== null) {
            if (this._info.channels < 1 || this._info.channels > 2) {
                return false;
            }
        }

        if (this._info.sample_rate !== undefined && this._info.sample_rate !== null && this._info.sample_rate !== '') {
            const sampleRate = Number(this._info.sample_rate);
            if (!Number.isFinite(sampleRate) || !PLAYABLE_SAMPLE_RATES.has(sampleRate)) {
                return false;
            }
        }

        return true;
    }

    public getInfo(): AudioStreamInfo | null {
        return this._info;
    }
}