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

import { ConfigManager } from "./utils/ConfigManager";
import { inject, injectable, interfaces } from 'inversify';
import {
    EXEC_MODE_META, JE_COMMAND,
    META_JOB_KEY,
    META_JOB_QUEUE,
    NORMAL_JOB_KEY,
    SUBTITLE_COMPLETE_KEY, TYPES_VM, VIDEO_COMPLETE_KEY, VIDEO_COMPLETE_QUEUE,
    VIDEO_JOB_RESULT_KEY, VIDEO_MANAGER_COMMAND_EXCHANGE
} from './TYPES';
import { JobMessage } from './domains/JobMessage';
import { DatabaseService } from './services/DatabaseService';
import { mkdir, stat } from 'fs/promises';
import { JobStatus } from './domains/JobStatus';
import { Job } from './entity/Job';
import { Vertex } from './entity/Vertex';
import { basename } from "path";
import { JobApplication } from './JobApplication';
import { ActionType } from './domains/ActionType';
import { publishTranslationTerms } from './processors/TranslateSubtitleProcessor';
import { retranslationOutput, subtitleCompleteMessage, uploadType } from './services/OutputFiles';
import { FileManageService } from './services/FileManageService';
import { CMD_CANCEL, CMD_PAUSE, CommandMessage } from './domains/CommandMessage';
import { JobRepository } from './repository/JobRepository';
import {
    COMMAND_QUEUE,
    JOB_EXCHANGE,
    JOB_QUEUE,
    RabbitMQService,
    RemoteFile,
    Sentry,
    TYPES,
    VIDEO_MANAGER_COMMAND,
    VIDEO_MANAGER_EXCHANGE,
    VIDEO_MANAGER_GENERAL,
    VideoManagerMessage
} from '@irohalab/mira-shared';
import { JobManager } from './JobManager/JobManager';
import { randomUUID } from 'crypto';
import { getStdLogger } from './utils/Logger';
import { JobType } from './domains/JobType';
import { JobFailureMessage } from './domains/JobFailureMessage';
import { hostname } from 'os';
import { S3Service } from './services/S3Service';

const logger = getStdLogger();

@injectable()
export class JobExecutor implements JobApplication {
    public id: string;
    public execMode: string;
    private currentJM: JobManager;
    private isIdle: boolean;

    constructor(@inject(TYPES.ConfigManager) private _configManager: ConfigManager,
                @inject(TYPES.Sentry) private _sentry: Sentry,
                @inject(TYPES.RabbitMQService) private _rabbitmqService: RabbitMQService,
                private _fileManageService: FileManageService,
                private s3Service: S3Service,
                @inject(TYPES.DatabaseService) private _databaseService: DatabaseService,
                @inject(TYPES_VM.JobManagerFactory) private _jmFactory: interfaces.AutoFactory<JobManager>) {
        this.isIdle = true;
        this.execMode = process.env.EXEC_MODE;
    }

    public async start(): Promise<void> {
        if (this.execMode !== EXEC_MODE_META) {
            await this.s3Service.ensureSubtitleArchiveBucket();
        }

        const tmpDir = this._configManager.videoFileTempDir();
        let statObj = null;
        try {
            statObj = await stat(tmpDir)
        } catch (err) {
            if (err.code === 'ENOENT') {
                await mkdir(tmpDir, {recursive: true});
            } else {
                logger.error(err);
                this._sentry.capture(err);
            }
        }

        if (statObj && !statObj.isDirectory()) {
            throw new Error(tmpDir + 'exists but is not a directory');
        }

        this.id = await this._configManager.jobExecutorId();

        await this._rabbitmqService.initPublisher(VIDEO_MANAGER_EXCHANGE, 'direct', VIDEO_MANAGER_GENERAL);
        await this._rabbitmqService.initPublisher(VIDEO_MANAGER_EXCHANGE, 'direct', VIDEO_JOB_RESULT_KEY);
        await this._rabbitmqService.initPublisher(VIDEO_MANAGER_EXCHANGE, 'direct', VIDEO_COMPLETE_KEY);
        await this._rabbitmqService.initConsumer(VIDEO_MANAGER_EXCHANGE, 'direct', VIDEO_COMPLETE_QUEUE, VIDEO_COMPLETE_KEY, 1);
        await this._rabbitmqService.initPublisher(VIDEO_MANAGER_EXCHANGE, 'direct', SUBTITLE_COMPLETE_KEY);
        await this._rabbitmqService.initConsumer(VIDEO_MANAGER_EXCHANGE, 'direct', SUBTITLE_COMPLETE_KEY, SUBTITLE_COMPLETE_KEY, 1);
        await this._rabbitmqService.initConsumer(VIDEO_MANAGER_COMMAND_EXCHANGE, 'fanout', this.getCommandQueueName(), '');
        if (this.execMode === EXEC_MODE_META) {
            await this._rabbitmqService.initConsumer(JOB_EXCHANGE, 'direct', META_JOB_QUEUE, META_JOB_KEY, 1);
            await this._rabbitmqService.consume(META_JOB_QUEUE, this.onJobReceived.bind(this));
        } else {
            await this._rabbitmqService.initConsumer(JOB_EXCHANGE, 'direct', JOB_QUEUE, NORMAL_JOB_KEY, 1);
            await this._rabbitmqService.consume(JOB_QUEUE, this.onJobReceived.bind(this));
        }
        await this._rabbitmqService.consume(this.getCommandQueueName(), this.onCommandReceived.bind(this));
        // await this.resumeJob();
    }

    public async stop(): Promise<void> {
        await this.pauseJob();
    }

    private async onJobReceived(msg: JobMessage): Promise<boolean> {
        if (this.isIdle) {
            const jobRepo = this._databaseService.getJobRepository();
            const job = await jobRepo.findOne({jobMessageId: msg.id});
            logger.info(msg.id + ' message received');
            if (job && job.status === JobStatus.Queueing) {
                let resume = false;
                if (job.jobExecutorId && job.jobExecutorId === this.id) {
                    // this job is paused previously and ran on this JobExecutor instance
                    resume = true;
                } else if (job.jobExecutorId && job.jobExecutorId !== this.id) {
                    // this job is paused previously but ran on another JobExecutor instance
                    logger.info(`Job ${job.id} with jobExecutorId ${job.jobExecutorId} isn't equal to current JobExecutor's id ${this.id}. requeue.`);
                    return false;
                } else {
                    // newly created job
                    resume = false;
                }
                try {
                    await this.processJob(job, resume);
                    logger.info('job processed');
                } catch (err) {
                    logger.error(err);
                    this._sentry.capture(err);
                }
                return true;
            } else if (!job) {
                // In this case, just do nothing and log error.
                const error = new Error('no job found in database');
                logger.error(error);
                this._sentry.capture(error);
                return true;
            } else {
                // we don't process the other status Job.
                return false;
            }
        } else {
            return false;
        }
    }

    private async onCommandReceived(msg: CommandMessage): Promise<boolean> {
        const jobRepo = this._databaseService.getJobRepository();
        let job: Job;
        switch(msg.command) {
            case CMD_CANCEL:
                job = await jobRepo.getCurrentJobExecutorRunningJob(this.id, msg.jobId);
                if (job) {
                    logger.info(`${msg.command} command received, canceling job`);
                    await this.cancelJob(job, jobRepo);
                }
                break;
            // TODO: remove the commented out code in next release.
            // case CMD_PAUSE:
            //     job = await jobRepo.getCurrentJobExecutorRunningJob(this.id, msg.jobId);
            //     if (job) {
            //         await this.pauseJob();
            //         return true;
            //     }
            //     break;
            default:
                logger.info(`${msg.command} command received, but not processed.`);
        }
        return true;
    }

    private async cancelJob(job: Job, jobRepo: JobRepository): Promise<void> {
        if (this.currentJM) {
            try {
                await this.currentJM.cancel();
                await this.finalizeJM();
            } catch (error) {
                logger.error(error);
                this._sentry.capture(error);
            }
        } else {
            // consider JM is exited before job status change. in this case, just update job status
            job.status = JobStatus.Canceled;
            job.jobExecutorId = null;
            await jobRepo.save(job);
        }
    }

    private async pauseJob(): Promise<void> {
        if (this.currentJM) {
            try {
                await this.currentJM.pause();
                await this.finalizeJM();
            } catch (error) {
                logger.error(error);
                this._sentry.capture(error);
            }
        }
    }

    private async resumeJob(): Promise<void> {
        try {
            const jobRepo = this._databaseService.getJobRepository();
            const job = await jobRepo.findOne({jobExecutorId: this.id, status: JobStatus.Pause});
            if (job) {
                await this.processJob(job, true);
                logger.info('job processed');
            }
        } catch (err) {
            logger.error(err);
            this._sentry.capture(err);
        }
    }

    private async processJob(job: Job, resume: boolean): Promise<void> {
        this.isIdle = false;
        this.currentJM = this._jmFactory();
        this.currentJM.events.on(JobManager.EVENT_JOB_FINISHED, async (finishedJobId: string) => {
            // find all output path
            try {
                job = await this._databaseService.getJobRepository().findOne({id:finishedJobId});
                const outputVertices = await this._databaseService.getVertexRepository().getOutputVertices(finishedJobId);
                await this.notifyFinished(job, outputVertices);
            } catch (err) {
                logger.error(err);
                this._sentry.capture(err);
                if (job?.jobMessage?.operation === 'retranslate') {
                    if (!job.jobMessage.retranslationError) {
                        job.status = JobStatus.UnrecoverableError;
                        job.jobMessage.retranslationError = 'Could not upload the translated subtitle.';
                    }
                    await this._databaseService.getJobRepository().save(job);
                }
            } finally {
                await this.finalizeJM();
            }
        });

        this.currentJM.events.on(JobManager.EVENT_JOB_FAILED, async (jobId: string) => {
            try {
                await this.finalizeJM();
                await this.sendJobFailureMessage(jobId);
            } catch (err) {
                logger.error(err);
                this._sentry.capture(err);
            }
        });
        try {
            await this.currentJM.start(job.id, this.id, resume);
        } catch (error) {
            job.status = JobStatus.UnrecoverableError;
            await this._databaseService.getJobRepository().save(job);
            logger.error(error);
            this._sentry.capture(error);
            await this.finalizeJM();
        }
    }

    // private static async normalizeFilename(originalFilename: string, outputPath: string): Promise<string> {
    //     const ext = extname(originalFilename);
    //     const originalBasename = basename(originalFilename, ext);
    //     const outputPathDir = dirname(outputPath);
    //     const normalizedOutputPath = join(outputPathDir, originalBasename + extname(outputPath));
    //     await rename(outputPath, normalizedOutputPath);
    //     return normalizedOutputPath;
    // }

    private async notifyFinished(job: Job, outputVertices: Vertex[]): Promise<void> {
        const published = job.jobMessage.operation === 'retranslate'
            ? await this.notifySubtitleFinished(job, outputVertices)
            : await this.notifyVideoFinished(job, outputVertices);
        const translation = outputVertices.find(v => v.actionType === ActionType.TranslateSubtitle);
        if (published && job.status === JobStatus.Finished && translation) {
            try {
                await publishTranslationTerms(job.jobMessage, translation, this._databaseService.getTranslationGuideRepository());
            } catch {
                logger.warn(`Failed to publish subtitle suggestions for job ${job.id}`);
            }
        }
    }

    private async notifySubtitleFinished(job: Job, outputs: Vertex[]): Promise<boolean> {
        const vertex = retranslationOutput(job.jobMessage, outputs);
        const uri = await this.s3Service.upload(vertex.outputPath, 'subtitle', vertex.id);
        if (!uri) {
            throw new Error('Retranslation requires S3 storage');
        }
        const message = subtitleCompleteMessage(job.jobMessage, vertex, uri);
        try {
            if (!await this._rabbitmqService.publish(VIDEO_MANAGER_EXCHANGE, SUBTITLE_COMPLETE_KEY, message)) {
                throw new Error(`Could not publish subtitle completion for job ${job.id}`);
            }
        } catch (error) {
            job.jobMessage.retranslationError = 'Subtitle uploaded but notification failed. Reconcile the retranslation.';
            throw error;
        }
        return true;
    }

    private async notifyVideoFinished(job: Job, outputVertices: Vertex[]): Promise<boolean> {
        const msg = new VideoManagerMessage();
        msg.id = randomUUID();
        msg.processedFiles = outputVertices.map((vx) => {
            const outputPath = vx.outputPath;
            const remoteFile = new RemoteFile();
            remoteFile.filename = basename(outputPath);
            remoteFile.fileLocalPath = outputPath;
            remoteFile.fileUri = this._configManager.getFileUrl(remoteFile.filename, job.jobMessageId);
            if (vx.action?.outputArtifact) {
                remoteFile.artifactMeta = { ...vx.action.outputArtifact };
            }
            return remoteFile;
        });

        const thumbnailPath = new RemoteFile();
        thumbnailPath.filename = basename(job.metadata.thumbnailPath);
        thumbnailPath.fileLocalPath = job.metadata.thumbnailPath;
        thumbnailPath.fileUri = this._configManager.getFileUrl(thumbnailPath.filename, job.jobMessageId);
        const keyframeImagePathList = job.metadata.keyframeImagePathList.map((p) => {
            const keyframeImagePath = new RemoteFile();
            keyframeImagePath.filename = basename(p);
            keyframeImagePath.fileLocalPath = p;
            keyframeImagePath.fileUri = this._configManager.getFileUrl(keyframeImagePath.filename, job.jobMessageId);
            return keyframeImagePath;
        });

        msg.metadata = Object.assign({}, job.metadata, {thumbnailPath, keyframeImagePathList});
        msg.jobExecutorId = this.id;
        msg.bangumiId = job.jobMessage.bangumiId;
        msg.videoId = job.jobMessage.videoId;
        msg.downloadTaskId = job.jobMessage.downloadTaskId;
        msg.isProcessed = job.jobMessage.jobType === JobType.NORMAL_JOB;

        const useS3 = this._configManager.storageType() === 'S3';
        if (useS3) {
            for (let i = 0; i < msg.processedFiles.length; i++) {
                const processedFile = msg.processedFiles[i];
                const vx = outputVertices[i];
                processedFile.fileUri = await this.s3Service.upload(processedFile.fileLocalPath, uploadType(vx), vx.id);
                logger.info(`Uploaded ${processedFile.fileUri}`);
            }
            for (const keyframeImagePath of keyframeImagePathList) {
                keyframeImagePath.fileUri = await this.s3Service.upload(keyframeImagePath.fileLocalPath, 'image');
                logger.info(`Uploaded ${keyframeImagePath.fileUri}`);
            }
            msg.metadata.thumbnailPath.fileUri = await this.s3Service.upload(thumbnailPath.fileLocalPath, 'image');
        }
        return this._rabbitmqService.publish(VIDEO_MANAGER_EXCHANGE, useS3 ? VIDEO_COMPLETE_KEY : VIDEO_MANAGER_GENERAL, msg);
    }

    private async sendJobFailureMessage(jobId: string) {
        const msg = new JobFailureMessage();
        msg.jobId = jobId;
        await this._rabbitmqService.publish(VIDEO_MANAGER_EXCHANGE, VIDEO_JOB_RESULT_KEY, msg);
    }

    private async finalizeJM(): Promise<void> {
        if (this.currentJM) {
            try {
                this.currentJM.events.removeAllListeners();
                await this.currentJM.dispose();
            } catch (e) {
                logger.error(e);
            }
            this.currentJM = null;
        }
        this.isIdle = true;
    }

    private getCommandQueueName(): string {
        return `je_command_queue_${hostname()}_${this.id.substring(0, 5)}`;
    }

    private getCommandBindingKey(): string {
        return `${JE_COMMAND}.${hostname()}.${this.id.substring(0, 5)}`;
    }
}