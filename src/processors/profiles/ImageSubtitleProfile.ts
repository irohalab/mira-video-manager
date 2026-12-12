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
import { AudioStreamInfo, StreamInfo, SubtitleStreamInfo } from '../../domains/Media/StreamInfo';
import { AudioStream } from '../../utils/Runtime/AudioStream';
import { MediaContainer } from '../../utils/Runtime/MediaContainer';
import { getStreamsWithFfprobe } from '../../utils/VideoProber';
import { BaseProfile } from './BaseProfile';

export type ImageSubtitleExtraData = {
    propertyName?: string;
    propertyValueRegex?: string;
    selectDefault?: boolean | string;
    audioPropertyName?: string;
    audioPropertyValueRegex?: string;
    audioSelectDefault?: boolean | string;
};

const DEFAULT_PROPERTY = 'tags.language';
const DEFAULT_PROPERTY_VALUE_REGEX = '(chinese|zh|chi|zho|chs|cht)';
const IMAGE_SUBTITLE_CODECS = new Set([
    'hdmv_pgs_subtitle',
    'pgs',
    'dvd_subtitle',
    'dvb_subtitle',
    'dvbsub',
    'xsub',
    'dvb_teletext'
]);

/**
 * Burn embedded image-based subtitles (e.g. PGS / VobSub / DVB) into H.264 video via FFmpeg overlay filter.
 * Copies the mapped audio stream when it is already AAC, and encodes it to AAC otherwise.
 */
export class ImageSubtitleProfile extends BaseProfile {
    public static profileName = 'image_subtitle';

    constructor(
        action: ConvertAction,
        private _extraData: ImageSubtitleExtraData = {},
        fontsDir: string = '',
        private _getStreams: (input: string) => Promise<StreamInfo[]> = getStreamsWithFfprobe
    ) {
        super(action, fontsDir);
    }

    public async getCommandArgs(): Promise<string[]> {
        if (!this.action.videoFilePath) {
            throw new Error('videoFilePath is required for ImageSubtitleProfile');
        }
        const streams = await this._getStreams(this.action.videoFilePath);
        const mediaContainer = new MediaContainer({ format: null, streams });
        const videoStream = mediaContainer.getDefaultVideoStreamInfo();
        if (!videoStream) {
            throw new Error('Could not find video stream');
        }

        const subtitleStream = this.findImageSubtitleStream(streams);
        const needsScale = Boolean(
            subtitleStream.width &&
            subtitleStream.height &&
            videoStream.width &&
            videoStream.height &&
            (subtitleStream.width !== videoStream.width || subtitleStream.height !== videoStream.height)
        );
        // Use eof_action=pass (repeatlast=0) so framesync sets sync=0 on the subtitle input; otherwise
        // pgssubdec's UINT32_MAX end_display_time emits a +49.7d frame after video EOF and breaks MP4 muxing.
        const filterComplex = needsScale
            ? `[0:${subtitleStream.index}]scale=${videoStream.width}:${videoStream.height}[sub];[0:${videoStream.index}][sub]overlay=eof_action=pass[v]`
            : `[0:${videoStream.index}][0:${subtitleStream.index}]overlay=eof_action=pass[v]`;

        const inputArgs = ['-i', this.action.videoFilePath];
        const audioMapArgs: string[] = [];
        const audioCodecArgs: string[] = [];

        if (this.action.audioFilePath) {
            inputArgs.push('-i', this.action.audioFilePath);
            const externalStreams = await this._getStreams(this.action.audioFilePath);
            const externalContainer = new MediaContainer({ format: null, streams: externalStreams });
            if (externalContainer.audioStreamCount() === 0) {
                throw new Error('Could not find audio stream in audioFilePath');
            }
            const externalAudio = this.findAudioStream(externalStreams, externalContainer);
            if (!externalAudio) {
                throw new Error('Could not find audio stream in audioFilePath');
            }
            audioMapArgs.push('-map', `1:${externalAudio.index}`);
            this.appendAudioCodecArgs(externalAudio, audioCodecArgs);
        } else {
            const audioStream = this.findAudioStream(streams, mediaContainer);
            if (audioStream) {
                audioMapArgs.push('-map', `0:${audioStream.index}`);
                this.appendAudioCodecArgs(audioStream, audioCodecArgs);
            }
        }

        return [
            ...inputArgs,
            '-filter_complex', filterComplex,
            '-map', '[v]',
            ...audioMapArgs,
            '-c:v', 'libx264',
            '-pix_fmt', 'yuv420p',
            '-movflags', '+faststart',
            ...audioCodecArgs,
            '-strict', '-2'
        ];
    }

    private appendAudioCodecArgs(audio: AudioStreamInfo, audioCodecArgs: string[]): void {
        if (new AudioStream(audio).isPlayable()) {
            audioCodecArgs.push('-c:a', 'copy');
            return;
        }
        audioCodecArgs.push('-c:a', 'aac');
        if (audio.channels !== undefined && audio.channels > 2) {
            audioCodecArgs.push('-ac', '2');
        }
        if (audio.sample_rate && Number(audio.sample_rate) > 48000) {
            audioCodecArgs.push('-ar', '48000');
        }
    }

    private findImageSubtitleStream(streams: StreamInfo[]): SubtitleStreamInfo {
        const imageSubStreams = streams.filter(
            (s): s is SubtitleStreamInfo =>
                s.codec_type === 'subtitle' &&
                Boolean(s.codec_name && IMAGE_SUBTITLE_CODECS.has(s.codec_name.toLowerCase()))
        );
        if (imageSubStreams.length === 0) {
            throw new Error('Could not find image-based subtitle track');
        }

        const extraData = this._extraData && typeof this._extraData === 'object' ? this._extraData : {};
        const isSelectDefault = extraData.selectDefault === true || extraData.selectDefault === 'true';
        const hasExplicitFilter = Boolean(extraData.propertyName && extraData.propertyValueRegex);

        if (isSelectDefault && !hasExplicitFilter) {
            const defaultTrack = imageSubStreams.find(s => s.disposition?.default === 1);
            if (defaultTrack) {
                return defaultTrack;
            }
        }

        const propertyName = hasExplicitFilter ? extraData.propertyName : DEFAULT_PROPERTY;
        const propertyValueRegex = hasExplicitFilter ? extraData.propertyValueRegex : DEFAULT_PROPERTY_VALUE_REGEX;
        const pvNamePaths = propertyName.split('.');
        const pvRegExp = new RegExp(propertyValueRegex, 'i');

        for (const info of imageSubStreams) {
            if (isSelectDefault && info.disposition?.default === 1) {
                return info;
            }
            if (this.matchesStreamProperty(info, pvNamePaths, pvRegExp)) {
                return info;
            }
        }

        if (imageSubStreams.length === 1) {
            return imageSubStreams[0];
        }

        throw new Error('Could not find track that match condition');
    }

    private findAudioStream(streams: StreamInfo[], mediaContainer: MediaContainer): AudioStreamInfo | null {
        const audioStreams = streams.filter(
            (s): s is AudioStreamInfo => s.codec_type === 'audio'
        );
        const extraData = this._extraData && typeof this._extraData === 'object' ? this._extraData : {};
        const isSelectDefault = extraData.audioSelectDefault === true || extraData.audioSelectDefault === 'true';
        const { audioPropertyName, audioPropertyValueRegex } = extraData;

        if (!audioPropertyName || !audioPropertyValueRegex) {
            return mediaContainer.getDefaultAudioStreamInfo();
        }

        if (audioStreams.length === 0) {
            throw new Error('Could not find audio track that match condition');
        }

        const pvNamePaths = audioPropertyName.split('.');
        const pvRegExp = new RegExp(audioPropertyValueRegex, 'i');

        for (const info of audioStreams) {
            if (isSelectDefault && info.disposition?.default === 1) {
                return info;
            }
            if (this.matchesStreamProperty(info, pvNamePaths, pvRegExp)) {
                return info;
            }
        }

        if (audioStreams.length === 1) {
            return audioStreams[0];
        }

        throw new Error('Could not find audio track that match condition');
    }

    private matchesStreamProperty(info: StreamInfo, pvNamePaths: string[], pvRegExp: RegExp): boolean {
        let prop: any = info;
        for (const p of pvNamePaths) {
            prop = prop?.[p];
            if (prop === undefined || prop === null) {
                return false;
            }
        }
        return (typeof prop === 'string' || typeof prop === 'number') && pvRegExp.test(String(prop));
    }
}
