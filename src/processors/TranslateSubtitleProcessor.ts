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

import { TYPES } from '@irohalab/mira-shared';
import { randomUUID, subtle } from 'crypto';
import { createReadStream } from 'fs';
import { mkdir, open, readFile, rename, rm, writeFile } from 'fs/promises';
import { inject, injectable } from 'inversify';
import { dirname, join } from 'path';
import { Readable } from 'stream';
import { LlmApiError } from '../agent/LlmApiError';
import { LlmClient, LlmUsage } from '../agent/LlmClient';
import { AudioComparisonClient, compareWindow } from '../agent/translation/AudioComparison';
import { allowsTranslation, retranslationSource } from '../agent/translation/SubtitlePolicy';
import { SubtitleWorker } from '../agent/translation/SubtitleWorker';
import { readScript } from '../agent/translation/TimedText';
import { TranslationContext } from '../agent/translation/TranslationContext';
import { ActionType } from '../domains/ActionType';
import { translationLanguage } from '../domains/AgentConfig';
import { ExtractAction } from '../domains/ExtractAction';
import { ExtractTarget } from '../domains/ExtractTarget';
import { JobMessage } from '../domains/JobMessage';
import { OutputArtifactMeta } from '../domains/OutputArtifactMeta';
import { ScriptFormat, TranslateSubtitleAction, TranslationFormat } from '../domains/TranslateSubtitleAction';
import { Vertex } from '../entity/Vertex';
import { earlierSuggestions, TranslationGuideRepository } from '../repository/TranslationGuideRepository';
import { DatabaseService } from '../services/DatabaseService';
import { FileManageService } from '../services/FileManageService';
import { S3Service } from '../services/S3Service';
import { TYPES_VM } from '../TYPES';
import { ConfigManager } from '../utils/ConfigManager';
import { LOG_END_FLAG, translatorLogPath } from '../utils/Logger';
import { VideoProcessor } from './VideoProcessor';

const PROMPT_VERSION = 6;

@injectable()
export class TranslateSubtitleProcessor implements VideoProcessor {
    private controller = new AbortController();
    private log: (msg: string, channel: 'stdout' | 'stderr') => void;
    private job: JobMessage;
    private source: { path: string; meta: OutputArtifactMeta };
    private reference?: Vertex;
    private audio?: Vertex;
    private usage: LlmUsage = {};

    constructor(@inject(TYPES.ConfigManager) private config: ConfigManager,
                @inject(TYPES.DatabaseService) private database: DatabaseService,
                @inject(TYPES_VM.LlmClient) private text: LlmClient,
                @inject(TYPES_VM.AudioComparisonClient) private listener: AudioComparisonClient,
                private context: TranslationContext,
                private files: FileManageService) {}

    public async prepare(job: JobMessage, vertex: Vertex): Promise<void> {
        const action = vertex.action as TranslateSubtitleAction;
        const { translationModel, listenerModel } = this.config.llmConfig();
        if (!allowsTranslation(job) || job.jobId !== vertex.jobId ||
            !job.bangumiId || action.outputArtifact?.origin !== 'ai' ||
            action.outputArtifact.format !== (job.agentConfig.translationFormat || 'vtt') ||
            action.outputArtifact.language !== translationLanguage(job.agentConfig.targetSubtitleLanguage)) {
            throw new Error('Invalid translation job or output contract');
        }
        if (this.config.storageType() === 'S3') {
            S3Service.archiveBucket(this.config);
        }
        const bindings = action.inputBindings;
        if (!!bindings.audio !== !!listenerModel || !!bindings.audio !== !!action.audioTrack) {
            throw new Error('Listener configuration does not match the verified translation plan');
        }
        const vertices = await this.database.getVertexRepository().getVertexMap(job.jobId);
        const parents = vertex.upstreamVertexIds.map(id => vertices[id]);
        const resolve = (id: string, target: ExtractTarget) => {
            const parent = parents.find(v => v?.action.id === id);
            if (!parent?.outputPath || parent.actionType !== ActionType.Extract ||
                (parent.action as ExtractAction).extractTarget !== target) {
                throw new Error(`Missing translation ${target} input`);
            }
            return parent;
        };
        this.audio = bindings.audio && resolve(bindings.audio, ExtractTarget.AudioStream);
        if (job.operation === 'retranslate') {
            const archive = retranslationSource(job, this.config);
            if (bindings.subtitle || bindings.referenceSubtitle || parents.length !== 1 || !this.audio ||
                this.audio.action.outputArtifact || vertex.downstreamVertexIds.length) {
                throw new Error('Retranslation requires only the audio extraction parent');
            }
            this.source = { path: this.files.getLocalPath(archive.filename, job.id), meta: archive.artifactMeta };
        } else {
            const source = resolve(bindings.subtitle, ExtractTarget.Subtitle);
            this.reference = bindings.referenceSubtitle && resolve(bindings.referenceSubtitle, ExtractTarget.Subtitle);
            if (source.action.outputArtifact?.origin !== 'source' || source.action.outputArtifact.clientPlayable !== false ||
                source === this.reference || this.reference?.action.outputArtifact || this.audio?.action.outputArtifact ||
                parents.length !== 1 + Number(!!this.audio) + Number(!!this.reference)) {
                throw new Error('Invalid translation extraction bindings');
            }
            this.source = { path: source.outputPath, meta: source.action.outputArtifact };
        }
        action.outputArtifact.model = translationModel;
        this.job = job;
        vertex.outputPath = this.files.getLocalPath(`${vertex.id}.${action.outputArtifact.format}`, job.id);
    }

    public async process(vertex: Vertex): Promise<string> {
        const action = vertex.action as TranslateSubtitleAction;
        const { signal } = this.controller;
        const { language, format, model } = action.outputArtifact;
        const job = this.job;
        const path = await checkpointPath(vertex.outputPath, job.jobId, action.id);
        const progress = (msg: string) => this.log?.(msg, 'stdout');
        const onUsage = (usage: LlmUsage) => this.recordUsage(usage);
        signal.throwIfAborted();
        const primary = await readScript(this.source.path, signal);
        const secondary = this.reference && await readScript(this.reference.outputPath, signal);
        const sourceMeta = this.source.meta;
        const guide = await this.database.getTranslationGuideRepository().get({ bangumiId: job.bangumiId, language });
        const header = {
            job: job.jobId, action: action.id, video: job.videoId, series: job.bangumiId, episode: job.fileMapping?.episodeNo,
            itemId: job.itemId, subItemId: job.subItemId,
            source: sourceMeta, sourceBytes: primary.length, referenceBytes: secondary?.length, duration: action.durationMs,
            track: action.audioTrack, language, format, model, listener: this.config.llmConfig().listenerModel,
            revision: guide.revision, prompt: job.agentConfig.translationPrompt, version: PROMPT_VERSION
        };
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        const checkpoint = await loadCheckpoint(path, signal);
        signal.throwIfAborted();
        const chatPath = translatorLogPath(this.config.jobLogPath(), job.jobId, vertex.id);
        const logWriteFailure = (error: NodeJS.ErrnoException): undefined => {
            if (!error.code) {
                throw error;
            }
            this.log?.(`Could not write translator chat log (${error.code})`, 'stderr');
            return undefined;
        };
        await using chat = await openChatLog(chatPath).catch(logWriteFailure);
        const reply = async (line: string) => {
            if (chat) {
                await chat.appendFile(`${line}\n`).catch(logWriteFailure);
            }
        };
        await using worker = new SubtitleWorker(signal);
        const audio = this.audio && createReadStream(this.audio.outputPath, { signal, highWaterMark: 256 * 1024 });
        let output: Uint8Array;
        try {
            output = await worker.run({
                type: 'translate', header, checkpoint, model, language, format: format as TranslationFormat,
                prompt: job.agentConfig.translationPrompt, durationMs: action.durationMs,
                source: { bytes: primary, language: sourceMeta.language, format: sourceMeta.format as ScriptFormat },
                reference: secondary && {
                    bytes: secondary, language: 'ja', format: (this.reference.action as ExtractAction).outputExtname as ScriptFormat
                },
                audioTrack: action.audioTrack,
                audio: audio && Readable.toWeb(audio, { strategy: { highWaterMark: 1 } })
            }, {
                progress,
                reply,
                load: async () => {
                    const context = await this.context.load(job, signal, progress);
                    return { context, guide: { ...guide, suggestions: earlierSuggestions(guide, context.episodeNo) } };
                },
                save: bytes => atomicWrite(path, bytes, signal),
                compare: (window, reference, names) => compareWindow(this.listener, this.audio.outputPath, window,
                    action.audioTrack, reference, names, signal, onUsage, this.log, reply),
                generate: async request => {
                    const timeout = AbortSignal.any([signal, AbortSignal.timeout(120000)]);
                    try {
                        const value = await this.text.generateStructured({ ...request, signal: timeout, onUsage });
                        timeout.throwIfAborted();
                        return { value };
                    } catch (error) {
                        signal.throwIfAborted();
                        if (error instanceof LlmApiError && error.statusCode && !error.retryable) {
                            return { error: `provider HTTP ${error.statusCode}`, retryable: false };
                        }
                        return { error: timeout.aborted ? 'request timed out' : 'model request failed', retryable: true };
                    }
                }
            });
        } finally {
            audio?.destroy();
            await reply(JSON.stringify({ msg: LOG_END_FLAG }));
        }
        await atomicWrite(vertex.outputPath, output, signal);
        if (signal.aborted) {
            await rm(vertex.outputPath, { force: true });
            signal.throwIfAborted();
        }
        return vertex.outputPath;
    }

    public registerLogHandler(callback: (msg: string, ch: 'stdout' | 'stderr') => void): void {
        this.log = callback;
    }

    public async cancel(): Promise<void> {
        this.controller.abort();
    }

    public async dispose(): Promise<void> {
        this.log = null;
    }

    private recordUsage(usage: LlmUsage): void {
        if (this.controller.signal.aborted) {
            return;
        }
        for (const key of ['promptTokens', 'completionTokens', 'totalTokens'] as const) {
            if (Number.isSafeInteger(usage[key]) && usage[key] >= 0) {
                this.usage[key] = (this.usage[key] || 0) + usage[key];
            }
        }
        if (Object.keys(this.usage).length) {
            this.log?.(JSON.stringify({ totalUsage: this.usage }), 'stdout');
        }
    }
}

async function openChatLog(path: string) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    return open(path, 'w', 0o600);
}

// A canceled vertex gets a new ID on resume. Only the job + action identify its accepted work.
async function checkpointPath(outputPath: string, jobId: string, actionId: string): Promise<string> {
    const digest = await subtle.digest('SHA-256', Buffer.from(JSON.stringify([jobId, actionId])));
    const id = Buffer.from(digest).toString('hex');
    return join(dirname(outputPath), '.subtitle-work', `${id}.json`);
}

async function loadCheckpoint(path: string, signal?: AbortSignal): Promise<Buffer | undefined> {
    try {
        return await readFile(path, { signal });
    } catch (error) {
        if (error.code !== 'ENOENT') {
            throw error;
        }
    }
}

async function atomicWrite(path: string, value: Uint8Array, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const partial = `${path}.${randomUUID()}.part`;
    try {
        await writeFile(partial, value, { mode: 0o600, flag: 'wx', signal });
        signal.throwIfAborted();
        await rename(partial, path);
    } finally {
        await rm(partial, { force: true });
    }
}

export async function publishTranslationTerms(job: JobMessage, vertex: Vertex, repo: TranslationGuideRepository): Promise<void> {
    const checkpoint = await loadCheckpoint(await checkpointPath(vertex.outputPath, job.jobId, vertex.action.id));
    if (!checkpoint) {
        return;
    }
    await using worker = new SubtitleWorker();
    const { episodeNo, proposals } = await worker.run({ type: 'terms', checkpoint });
    if (episodeNo && proposals?.length) {
        await repo.publish({ bangumiId: job.bangumiId, language: vertex.action.outputArtifact.language }, episodeNo, proposals);
    }
}
