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

import { inject, injectable, optional } from 'inversify';
import {
    RabbitMQService,
    RemoteFile,
    Sentry,
    TYPES,
    VIDEO_MANAGER_EXCHANGE,
    VIDEO_MANAGER_GENERAL,
    VideoManagerMessage
} from '@irohalab/mira-shared';
import { basename } from 'path';
import { randomUUID } from 'crypto';
import { DatabaseService } from './DatabaseService';
import { ConfigManager } from '../utils/ConfigManager';
import { Job } from '../entity/Job';
import { Vertex } from '../entity/Vertex';
import { JobType } from '../domains/JobType';
import { getStdLogger } from '../utils/Logger';
import { SUBTITLE_COMPLETE_KEY, VIDEO_COMPLETE_KEY } from '../TYPES';
import { S3Service, S3UploadFileType } from './S3Service';
import { retranslationOutput, subtitleCompleteMessage, uploadType } from './OutputFiles';

const logger = getStdLogger();

export interface ReconciliationResult {
    /** number of finished jobs that were re-notified */
    reconciled: number;
    /** number of finished jobs that were skipped (e.g. no output files) */
    skipped: number;
    /** jobIds/videoIds that were re-notified */
    jobs: { jobId: string, videoId: string, bangumiId: string }[];
}

/**
 * Re-publishes the VideoManagerMessage for already finished jobs so the download
 * manager re-runs its post-processing pipeline (which now publishes the
 * download_complete AMQP message). This is used to recover VideoFiles/Episodes
 * that never received the original completion notification (e.g. jobs that
 * finished while the legacy Albireo RPC endpoint was unavailable).
 *
 * The routing key mirrors JobExecutor.notifyFinished: in S3 mode the message is
 * sent to the video_complete queue of the video manager, otherwise it is sent
 * with the general video manager routing key.
 *
 * The caller (UI) provides the specific video file ids to reconcile. Only jobs
 * that are Finished and not cleaned are eligible, because their output vertices
 * and files must still be available.
 */
@injectable()
export class JobReconciliationService {
    constructor(@inject(TYPES.DatabaseService) private _databaseService: DatabaseService,
                @inject(TYPES.RabbitMQService) private _mqService: RabbitMQService,
                @inject(TYPES.ConfigManager) private _configManager: ConfigManager,
                @inject(TYPES.Sentry) private _sentry: Sentry,
                @optional() private _s3Service?: S3Service) {
    }

    public async reconcileFinishedJobs(videoFileIds: string[], operation?: 'retranslate'): Promise<ReconciliationResult> {
        const jobRepo = this._databaseService.getJobRepository(true);
        const vertexRepo = this._databaseService.getVertexRepository();
        const jobs = await jobRepo.getReconcilableFinishedJobs(videoFileIds);

        const result: ReconciliationResult = { reconciled: 0, skipped: 0, jobs: [] };

        // Newest first. A subtitle must neither displace nor republish a video.
        const seen = new Set<string>();

        for (const job of jobs) {
            try {
                const {videoId, targetSubtitleLanguage} = job.jobMessage;
                const key = operation ? `${videoId}:${targetSubtitleLanguage}` : videoId;
                if (job.jobMessage.operation !== operation || seen.has(key)) {
                    continue;
                }
                seen.add(key);
                const outputVertices = await vertexRepo.getOutputVertices(job.id);
                if (outputVertices.length === 0 || (!operation && !job.metadata)) {
                    logger.warn(`Skip reconciliation for job ${job.id}: no output files or metadata`);
                    result.skipped++;
                    continue;
                }
                const msg = operation ? await this.buildSubtitleMessage(job, outputVertices)
                    : await this.buildVideoManagerMessage(job, outputVertices);
                const routingKey = operation ? SUBTITLE_COMPLETE_KEY :
                    this._configManager.storageType() === 'S3' ? VIDEO_COMPLETE_KEY : VIDEO_MANAGER_GENERAL;
                const published = await this._mqService.publish(VIDEO_MANAGER_EXCHANGE, routingKey, msg);
                if (published) {
                    if (operation && job.jobMessage.retranslationError) {
                        delete job.jobMessage.retranslationError;
                        await jobRepo.save(job);
                    }
                    result.reconciled++;
                    result.jobs.push({ jobId: job.id, videoId: msg.videoId, bangumiId: msg.bangumiId });
                    logger.info(`Re-published ${routingKey} for job ${job.id}, videoId: ${msg.videoId}`);
                } else {
                    result.skipped++;
                    logger.warn(`Failed to publish ${routingKey} for job ${job.id}`);
                }
            } catch (ex) {
                result.skipped++;
                logger.error(ex);
                this._sentry.capture(ex);
            }
        }
        return result;
    }

    private async buildSubtitleMessage(job: Job, outputs: Vertex[]) {
        if (this._configManager.storageType() !== 'S3') {
            throw new Error('Retranslation requires S3 storage');
        }
        const vertex = retranslationOutput(job.jobMessage, outputs);
        const file = await this.toRemoteFile(vertex.outputPath, 'subtitle', job.jobMessageId, vertex.id, true, true);
        return subtitleCompleteMessage(job.jobMessage, vertex, file.fileUri);
    }

    /**
     * Rebuilds the VideoManagerMessage from a finished job. File URIs are
     * reconstructed deterministically (no re-upload to S3), matching the URIs
     * produced by JobExecutor.notifyFinished.
     */
    private async buildVideoManagerMessage(job: Job, outputVertices: Vertex[]): Promise<VideoManagerMessage> {
        const msg = new VideoManagerMessage();
        msg.id = randomUUID();
        const translated = outputVertices.some(v => v.action?.outputArtifact?.origin === 'ai');
        msg.processedFiles = await Promise.all(outputVertices.map(async (vx) => {
            const preferPrefixedFallback = Boolean(job.jobMessage?.useAgent || vx.action?.outputArtifact);
            const rf = await this.toRemoteFile(
                vx.outputPath,
                uploadType(vx),
                job.jobMessageId,
                vx.id,
                preferPrefixedFallback,
                translated
            );
            if (vx.action?.outputArtifact) {
                rf.artifactMeta = { ...vx.action.outputArtifact };
            }
            return rf;
        }));

        const thumbnailPath = await this.toRemoteFile(job.metadata.thumbnailPath, 'image', job.jobMessageId);
        const keyframeImagePathList = await Promise.all((job.metadata.keyframeImagePathList || [])
            .map((p) => this.toRemoteFile(p, 'image', job.jobMessageId)));

        msg.metadata = Object.assign({}, job.metadata, { thumbnailPath, keyframeImagePathList });
        msg.jobExecutorId = job.jobExecutorId;
        msg.bangumiId = job.jobMessage.bangumiId;
        msg.videoId = job.jobMessage.videoId;
        msg.downloadTaskId = job.jobMessage.downloadTaskId;
        msg.isProcessed = job.jobMessage.jobType === JobType.NORMAL_JOB;
        return msg;
    }

    private async toRemoteFile(
        localPath: string,
        fileType: S3UploadFileType,
        jobMessageId: string,
        keyPrefix?: string,
        preferPrefixedFallback: boolean = false,
        translated: boolean = false
    ): Promise<RemoteFile> {
        const remoteFile = new RemoteFile();
        remoteFile.filename = basename(localPath);
        remoteFile.fileLocalPath = localPath;
        if (this._configManager.storageType() === 'S3') {
            const buckets = this._configManager.s3publicConfig();
            const bucket = fileType === 'archive' ? S3Service.archiveBucket(this._configManager)
                : fileType === 'image' ? buckets.imageBucket : buckets.videoBucket;
            if (translated || fileType === 'archive') {
                const key = S3Service.buildObjectKey(localPath, keyPrefix);
                if (!await this._s3Service?.objectExists(bucket, key)) {
                    throw new Error('Cannot reconcile a missing translated artifact');
                }
                remoteFile.fileUri = `s3://${bucket}/${key}`;
                return remoteFile;
            }
            const s3Key = this._s3Service
                ? await this._s3Service.resolveExistingObjectKey(bucket, localPath, keyPrefix, preferPrefixedFallback)
                : (preferPrefixedFallback ? S3Service.buildObjectKey(localPath, keyPrefix) : remoteFile.filename);
            remoteFile.fileUri = `s3://${bucket}/${s3Key}`;
        } else {
            remoteFile.fileUri = this._configManager.getFileUrl(remoteFile.filename, jobMessageId);
        }
        return remoteFile;
    }
}
