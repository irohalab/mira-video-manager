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

import { ConvertAction } from '../../domains/ConvertAction';
import { BaseProfile } from './BaseProfile';

export type StructuredVideoPreset = 'veryfast' | 'fast' | 'medium' | 'slow';

export interface StructuredProfileExtraData {
    video?: {
        codec?: 'copy' | 'h264';
        streamIndex?: number;
        crf?: number;
        preset?: StructuredVideoPreset;
        maxHeight?: number;
        deinterlace?: boolean;
        tonemapHdrToSdr?: boolean;
    };
    audio?: {
        codec?: 'copy' | 'aac';
        streamIndex?: number;
        downmixStereo?: boolean;
        sampleRate?: number;
        bitrateKbps?: number;
    };
    subtitle?: {
        burnIn?: boolean;
        forceFontName?: string;
    };
}

const VALID_PRESETS: ReadonlySet<string> = new Set(['veryfast', 'fast', 'medium', 'slow']);

export function escapeFfmpegSubtitlesFilterValue(value: string): string {
    return value
        .replace(/\\/g, '\\\\\\\\\\\\\\\\')
        .replace(/'/g, "\\\\\\'")
        .replace(/:/g, '\\\\:')
        .replace(/,/g, '\\,')
        .replace(/;/g, '\\;')
        .replace(/\[/g, '\\[')
        .replace(/\]/g, '\\]');
}

/**
 * Tier-1 parameterized FFmpeg profile for stream-index mapping, stereo downmixing,
 * deinterlacing, HDR-to-SDR tonemapping, resolution capping, and CRF/preset tuning.
 */
export class StructuredProfile extends BaseProfile {
    public static profileName = 'structured';

    constructor(
        action: ConvertAction,
        private _extraData: StructuredProfileExtraData = {},
        fontsDir: string = ''
    ) {
        super(action, fontsDir);
    }

    public async getCommandArgs(): Promise<string[]> {
        if (!this.action.videoFilePath) {
            throw new Error('videoFilePath is required for StructuredProfile');
        }

        const extra = this._extraData && typeof this._extraData === 'object' ? this._extraData : {};
        const videoCfg = extra.video || {};
        const audioCfg = extra.audio || {};
        const subCfg = extra.subtitle || {};

        const videoCodec = videoCfg.codec || 'h264';
        if (videoCodec !== 'copy' && videoCodec !== 'h264') {
            throw new Error(`Unsupported StructuredProfile video.codec: ${videoCodec}`);
        }

        const audioCodec = audioCfg.codec || 'aac';
        if (audioCodec !== 'copy' && audioCodec !== 'aac') {
            throw new Error(`Unsupported StructuredProfile audio.codec: ${audioCodec}`);
        }

        const shouldBurnSub = Boolean(this.action.subtitlePath && subCfg.burnIn !== false);
        const hasVideoFilters = Boolean(
            videoCfg.deinterlace ||
            videoCfg.tonemapHdrToSdr ||
            videoCfg.maxHeight !== undefined ||
            shouldBurnSub
        );

        if (videoCodec === 'copy' && hasVideoFilters) {
            throw new Error('StructuredProfile video.codec="copy" cannot be combined with video filters or subtitle burn-in');
        }
        if (audioCodec === 'copy' && (
            audioCfg.downmixStereo ||
            audioCfg.sampleRate !== undefined ||
            audioCfg.bitrateKbps !== undefined
        )) {
            throw new Error(
                'StructuredProfile audio.codec="copy" cannot be combined with downmixStereo, sampleRate, or bitrateKbps'
            );
        }

        if (videoCfg.preset !== undefined && !VALID_PRESETS.has(videoCfg.preset)) {
            throw new Error(`Unsupported StructuredProfile video.preset: ${videoCfg.preset}`);
        }
        if (videoCfg.crf !== undefined && (!Number.isFinite(videoCfg.crf) || videoCfg.crf < 0 || videoCfg.crf > 51)) {
            throw new Error(`Invalid StructuredProfile video.crf: ${videoCfg.crf}`);
        }
        if (videoCfg.maxHeight !== undefined && (!Number.isInteger(videoCfg.maxHeight) || videoCfg.maxHeight < 64)) {
            throw new Error(`Invalid StructuredProfile video.maxHeight: ${videoCfg.maxHeight}`);
        }
        if (videoCfg.streamIndex !== undefined && (!Number.isInteger(videoCfg.streamIndex) || videoCfg.streamIndex < 0)) {
            throw new Error(`Invalid StructuredProfile video.streamIndex: ${videoCfg.streamIndex}`);
        }
        if (audioCfg.streamIndex !== undefined && (!Number.isInteger(audioCfg.streamIndex) || audioCfg.streamIndex < 0)) {
            throw new Error(`Invalid StructuredProfile audio.streamIndex: ${audioCfg.streamIndex}`);
        }
        if (audioCfg.sampleRate !== undefined && (
            !Number.isInteger(audioCfg.sampleRate) ||
            audioCfg.sampleRate < 8000 ||
            audioCfg.sampleRate > 48000
        )) {
            throw new Error(`Invalid StructuredProfile audio.sampleRate: ${audioCfg.sampleRate}`);
        }
        if (audioCfg.bitrateKbps !== undefined && (!Number.isFinite(audioCfg.bitrateKbps) || audioCfg.bitrateKbps <= 0)) {
            throw new Error(`Invalid StructuredProfile audio.bitrateKbps: ${audioCfg.bitrateKbps}`);
        }

        const args: string[] = ['-i', this.action.videoFilePath];
        if (this.action.audioFilePath) {
            args.push('-i', this.action.audioFilePath);
        }

        // Map video stream
        if (videoCfg.streamIndex !== undefined) {
            args.push('-map', `0:${videoCfg.streamIndex}`);
        } else {
            args.push('-map', '0:v:0');
        }

        // Map audio stream
        if (this.action.audioFilePath) {
            args.push('-map', audioCfg.streamIndex !== undefined ? `1:${audioCfg.streamIndex}` : '1:a:0');
        } else if (audioCfg.streamIndex !== undefined) {
            args.push('-map', `0:${audioCfg.streamIndex}`);
        } else {
            args.push('-map', '0:a:0');
        }

        // Video filter chain & codec options
        if (videoCodec === 'copy') {
            args.push('-c:v', 'copy');
        } else {
            const vfParts: string[] = [];
            if (videoCfg.deinterlace) {
                vfParts.push('bwdif=mode=send_frame:parity=auto:deint=all');
            }
            if (videoCfg.tonemapHdrToSdr) {
                vfParts.push(
                    'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,' +
                    'tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p'
                );
            }
            if (videoCfg.maxHeight !== undefined) {
                const evenHeight = videoCfg.maxHeight % 2 === 0 ? videoCfg.maxHeight : videoCfg.maxHeight - 1;
                vfParts.push(`scale=-2:min(${evenHeight}\\,ih)`);
            }
            if (shouldBurnSub && this.action.subtitlePath) {
                const escapedSub = escapeFfmpegSubtitlesFilterValue(this.action.subtitlePath);
                const effectiveFontsDir = this.action.fontsDirPath || this.fontsDir;
                const forceFontName = subCfg.forceFontName || this.action.forceFontName;
                let subFilter = `subtitles=filename=${escapedSub}`;
                if (effectiveFontsDir) {
                    subFilter += `:fontsdir=${escapeFfmpegSubtitlesFilterValue(effectiveFontsDir)}`;
                }
                if (forceFontName) {
                    subFilter += `:force_style=${escapeFfmpegSubtitlesFilterValue(`Fontname=${forceFontName}`)}`;
                }
                vfParts.push(subFilter);
            }

            if (vfParts.length > 0) {
                args.push('-vf', vfParts.join(','));
            }
            args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p');
            if (videoCfg.preset) {
                args.push('-preset', videoCfg.preset);
            }
            if (videoCfg.crf !== undefined) {
                args.push('-crf', String(videoCfg.crf));
            }
        }

        // Audio codec options
        if (audioCodec === 'copy') {
            args.push('-c:a', 'copy');
        } else {
            args.push('-c:a', 'aac');
            if (audioCfg.downmixStereo) {
                args.push('-ac', '2');
            }
            if (audioCfg.sampleRate !== undefined) {
                args.push('-ar', String(audioCfg.sampleRate));
            }
            if (audioCfg.bitrateKbps !== undefined) {
                args.push('-b:a', `${Math.round(audioCfg.bitrateKbps)}k`);
            }
        }

        args.push('-movflags', '+faststart', '-strict', '-2');
        return args;
    }
}
