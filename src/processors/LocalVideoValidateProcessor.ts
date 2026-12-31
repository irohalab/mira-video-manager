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

import { VideoProcessor } from './VideoProcessor';
import { JobMessage } from '../domains/JobMessage';
import { Vertex } from '../entity/Vertex';
import { ValidateAction } from '../domains/ValidateAction';
import { ActionType } from '../domains/ActionType';
import { ExtractAction } from '../domains/ExtractAction';
import { ExtractTarget } from '../domains/ExtractTarget';
import { FileManageService } from '../services/FileManageService';
import { probeMedia } from '../utils/VideoProber';
import { MediaContainer } from '../utils/Runtime/MediaContainer';
import { VideoStream } from '../utils/Runtime/VideoStream';
import { AudioStream } from '../utils/Runtime/AudioStream';
import { inject, injectable, optional } from 'inversify';
import { access, copyFile, link, rename, rm } from 'fs/promises';
import { TYPES } from '@irohalab/mira-shared';
import { DatabaseService } from '../services/DatabaseService';

@injectable()
export class LocalVideoValidateProcessor implements VideoProcessor {
    private _controller: AbortController = new AbortController();
    private _logHandler: ((logChunk: string, ch: ('stdout' | 'stderr')) => void) | null = null;

    constructor(
        private _fileManager: FileManageService,
        @optional() @inject(TYPES.DatabaseService) private _databaseService?: DatabaseService
    ) {
    }

    public async cancel(): Promise<void> {
        if (this._controller) {
            this._controller.abort();
        }
        await this.dispose();
        return Promise.resolve(undefined);
    }

    public dispose(): Promise<void> {
        this._logHandler = null;
        return Promise.resolve(undefined);
    }

    public async prepare(jobMessage: JobMessage, vertex: Vertex): Promise<void> {
        this._controller = new AbortController();
        const action = vertex.action as ValidateAction;
        if (vertex.upstreamVertexIds && vertex.upstreamVertexIds.length > 0) {
            if (!this._databaseService) {
                throw new Error('DatabaseService is required for upstream vertex validation');
            }
            const verticesMap = await this._databaseService.getVertexRepository().getVertexMap(jobMessage.jobId);
            const parents = vertex.upstreamVertexIds.map(id => verticesMap?.[id]);
            const binding = action.inputBindings?.video;
            const upstreamVertex = binding ? parents.find(parent => parent?.action?.id === binding) : parents[0];
            if (parents.length > 1) {
                const isVideo = upstreamVertex?.actionType === ActionType.Convert ||
                    (upstreamVertex?.actionType === ActionType.Extract &&
                    (upstreamVertex.action as ExtractAction).extractTarget === ExtractTarget.KeepContainer);
                if (!binding || !isVideo || parents.length !== 2 ||
                    !parents.some(parent => parent?.actionType === ActionType.TranslateSubtitle && parent.outputPath)) {
                    throw new Error('A validation join requires inputBindings.video and one completed translation');
                }
            }
            if (!upstreamVertex || !upstreamVertex.outputPath) {
                throw new Error('Upstream vertex output path not found for validation');
            }
            action.videoFilePath = upstreamVertex.outputPath;
        } else {
            action.videoFilePath = this._fileManager.getLocalPath(jobMessage.videoFile.filename, jobMessage.id);
        }
        const outputFilename = action.outputFilename || (vertex.id + '.mp4');
        vertex.outputPath = this._fileManager.getLocalPath(outputFilename, jobMessage.id);
        return Promise.resolve(undefined);
    }

    public async process(vertex: Vertex): Promise<string> {
        const action = vertex.action as ValidateAction;
        const inputPath = await this.resolveInputPath(action, vertex);
        const probeResult = await probeMedia(inputPath);

        this.log(`format info of the media file ${inputPath}`, 'stdout');
        this.log(JSON.stringify(probeResult.format, null, 2), 'stdout');
        this.log(`streams info of the media file ${inputPath}`, 'stdout');
        for (const stream of probeResult.streams) {
            this.log(JSON.stringify(stream, null, 2), 'stdout');
        }

        const mediaContainerInfo = new MediaContainer(probeResult);
        const containerPlayable = mediaContainerInfo.isPlayable();
        const containerInfo = mediaContainerInfo.getContainerInfo();
        const defaultVideoInfo = mediaContainerInfo.getDefaultVideoStreamInfo();
        const defaultAudioInfo = mediaContainerInfo.getDefaultAudioStreamInfo();
        const videoTrack = new VideoStream(defaultVideoInfo);
        const audioTrack = new AudioStream(defaultAudioInfo);

        if (containerPlayable && !mediaContainerInfo.isStreamable()) {
            this.log('WARNING: MP4 moov atom is placed after mdat (not faststart)', 'stderr');
        }
        if (mediaContainerInfo.audioStreamCount() > 1) {
            this.log(`WARNING: found more than one audio streams (${mediaContainerInfo.audioStreamCount()})`, 'stderr');
        }
        if (mediaContainerInfo.subtitlesCount() > 0) {
            this.log(
                `WARNING: found ${mediaContainerInfo.subtitlesCount()} subtitle stream(s), the subtitle may not be able to show in player`,
                'stderr'
            );
        }

        const reasons: string[] = [];
        const compatibleParts: string[] = [];

        if (vertex.upstreamVertexIds.length > 1 && (mediaContainerInfo.subtitlesCount() || mediaContainerInfo.audioStreamCount() !== 1)) {
            reasons.push('Translated video must contain one audio track and no embedded subtitles');
        }

        if (containerPlayable && !mediaContainerInfo.isStreamable() && action?.requireStreamable) {
            reasons.push('MP4 moov atom is placed after mdat (not faststart / not streamable)');
        }

        if (!containerPlayable) {
            const formatName = containerInfo?.format_name ?? 'unknown';
            const majorBrand = containerInfo?.tags?.major_brand?.trim() || 'n/a';
            reasons.push(`container format is not playable MP4 (format_name="${formatName}", major_brand="${majorBrand}")`);
        } else {
            compatibleParts.push('container=mp4(ok)');
        }

        if (!defaultVideoInfo) {
            reasons.push('no video stream found');
        } else if (!videoTrack.isPlayable()) {
            const profile = defaultVideoInfo.profile ?? 'n/a';
            const pixFmt = defaultVideoInfo.pix_fmt ?? 'n/a';
            const bitDepth = defaultVideoInfo.bits_per_raw_sample ?? 'n/a';
            reasons.push(
                `video stream #${defaultVideoInfo.index} is not playable ` +
                `(codec_name="${defaultVideoInfo.codec_name}", profile="${profile}", pix_fmt="${pixFmt}", ` +
                `bits_per_raw_sample="${bitDepth}"; expected h264 yuv420p 8-bit)`
            );
        } else {
            compatibleParts.push(`video#${defaultVideoInfo.index}=${defaultVideoInfo.codec_name}/${defaultVideoInfo.pix_fmt}(ok)`);
        }

        if (!defaultAudioInfo) {
            reasons.push('no audio stream found');
        } else if (!audioTrack.isPlayable()) {
            const profile = defaultAudioInfo.profile ?? 'n/a';
            const channels = defaultAudioInfo.channels ?? 'n/a';
            const sampleRate = defaultAudioInfo.sample_rate ?? 'n/a';
            reasons.push(
                `audio stream #${defaultAudioInfo.index} is not playable ` +
                `(codec_name="${defaultAudioInfo.codec_name}", profile="${profile}", channels=${channels}, ` +
                `sample_rate="${sampleRate}"; expected aac LC/HE-AAC/HE-AACv2, 1-2 channels, 8000-48000 Hz)`
            );
        } else {
            compatibleParts.push(`audio#${defaultAudioInfo.index}=${defaultAudioInfo.codec_name}(ok)`);
        }

        if (reasons.length > 0) {
            for (const reason of reasons) {
                this.log(`VALIDATION ERROR: ${reason}`, 'stderr');
            }
            const compatibleSuffix = compatibleParts.length > 0 ? ` [compatible: ${compatibleParts.join(', ')}]` : '';
            throw new Error(`Video validation failed: ${reasons.join('; ')}${compatibleSuffix}`);
        }

        if (this._controller.signal.aborted) {
            return vertex.outputPath;
        }

        if (inputPath !== vertex.outputPath) {
            const isPostConversion = Boolean(vertex.upstreamVertexIds && vertex.upstreamVertexIds.length > 0);
            if (isPostConversion) {
                // Preserve the finished upstream Convert output so pause/resume cleanup on this
                // Validate vertex never deletes the upstream artifact.
                await rm(vertex.outputPath, { force: true });
                try {
                    await link(inputPath, vertex.outputPath);
                } catch {
                    await copyFile(inputPath, vertex.outputPath);
                }
                if (this._controller.signal.aborted) {
                    await rm(vertex.outputPath, { force: true });
                }
            } else {
                await rename(inputPath, vertex.outputPath);
            }
        }
        return vertex.outputPath;
    }

    public registerLogHandler(callback: (logChunk: string, ch: ('stdout' | 'stderr')) => void): void {
        this._logHandler = callback;
    }

    private log(message: string, ch: 'stdout' | 'stderr'): void {
        if (this._logHandler) {
            this._logHandler(message, ch);
        }
    }

    private async resolveInputPath(action: ValidateAction, vertex: Vertex): Promise<string> {
        if (action && action.videoFilePath) {
            try {
                await access(action.videoFilePath);
                return action.videoFilePath;
            } catch {
                // Fall back to vertex.outputPath if a resumed run already renamed the file.
            }
        }
        return vertex.outputPath;
    }
}