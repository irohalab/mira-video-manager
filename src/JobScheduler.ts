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
import { inject, injectable } from "inversify";
import { DatabaseService } from './services/DatabaseService';
import { VideoProcessRule } from './entity/VideoProcessRule';
import { ConditionParser } from './utils/ConditionParser';
import { JobMessage } from './domains/JobMessage';
import { Job } from './entity/Job';
import { JobStatus } from './domains/JobStatus';
import { JobApplication } from './JobApplication';
import { FileManageService } from './services/FileManageService';
import { CMD_CANCEL, CMD_RESUME, CommandMessage } from './domains/CommandMessage';
import { promisify } from 'util';
import {
    COMMAND_QUEUE,
    DOWNLOAD_MESSAGE_EXCHANGE,
    DOWNLOAD_MESSAGE_QUEUE,
    DownloadMQMessage,
    JOB_EXCHANGE,
    JOB_QUEUE, MQMessage,
    RabbitMQService,
    RemoteFile,
    Sentry,
    TYPES,
    VIDEO_MANAGER_COMMAND,
    VIDEO_MANAGER_EXCHANGE
} from '@irohalab/mira-shared';
import { randomUUID } from 'crypto';
import { getStdLogger } from './utils/Logger';
import {
    JS_COMMAND_QUEUE, JS_COMMAND,
    META_JOB_KEY,
    META_JOB_QUEUE,
    NORMAL_JOB_KEY,
    VIDEO_JOB_RESULT_KEY,
    VIDEO_JOB_RESULT_QUEUE,
    VIDEO_MANAGER_COMMAND_EXCHANGE, KEY_DOWNLOAD_MESSAGE
} from './TYPES';
import { JobType } from './domains/JobType';
import { ValidateAction } from './domains/ValidateAction';
import axios from 'axios';
import { JobFailureMessage } from './domains/JobFailureMessage';
import { translationLanguage } from './domains/AgentConfig';

const JOB_STATUS_CHECK_INTERVAL = 15 * 60 * 1000;
const sleep = promisify(setTimeout);

const logger = getStdLogger();
type ProcessingRequest = DownloadMQMessage & Pick<JobMessage, 'itemId' | 'subItemId' | 'operation' | 'targetSubtitleLanguage'>;

@injectable()
export class JobScheduler implements JobApplication {
    private _downloadMessageConsumeTag: string;
    private _videoManagerJobMessageConsumeTag: string;
    private _commandMessageConsumeTag: string;
    private _jobMessageConsumeTag: string;
    private _metaJobMessageConsumeTag: string;
    private _jobStatusCheckerTimerId: NodeJS.Timeout;
    private _cancelGraceDelayMs: number = 10000;

    constructor(@inject(TYPES.ConfigManager) private _configManager: ConfigManager,
                @inject(TYPES.DatabaseService) private _databaseService: DatabaseService,
                @inject(TYPES.Sentry) private _sentry: Sentry,
                private _fileManageService: FileManageService,
                @inject(TYPES.RabbitMQService) private _rabbitmqService: RabbitMQService) {
    }

    public async start(): Promise<void> {
        await this._rabbitmqService.initPublisher(JOB_EXCHANGE, 'direct', NORMAL_JOB_KEY);
        await this._rabbitmqService.initPublisher(JOB_EXCHANGE, 'direct', META_JOB_KEY);
        await this._rabbitmqService.initPublisher(VIDEO_MANAGER_COMMAND_EXCHANGE, 'fanout', '');
        await this._rabbitmqService.initConsumer(VIDEO_MANAGER_COMMAND_EXCHANGE, 'fanout', JS_COMMAND_QUEUE, '', 1);
        await this._rabbitmqService.initConsumer(VIDEO_MANAGER_EXCHANGE, 'direct', VIDEO_JOB_RESULT_QUEUE, VIDEO_JOB_RESULT_KEY, 1);
        await this._rabbitmqService.initConsumer(JOB_EXCHANGE, 'direct', JOB_QUEUE, NORMAL_JOB_KEY, 1);
        await this._rabbitmqService.initConsumer(DOWNLOAD_MESSAGE_EXCHANGE, 'direct', DOWNLOAD_MESSAGE_QUEUE, KEY_DOWNLOAD_MESSAGE);
        await this._rabbitmqService.initConsumer(JOB_EXCHANGE, 'direct', META_JOB_QUEUE, META_JOB_KEY, 1);
        this._downloadMessageConsumeTag = await this._rabbitmqService.consume(DOWNLOAD_MESSAGE_QUEUE, async (msg) => {
            try {
                await this.onDownloadMessage(msg as DownloadMQMessage);
                return true;
            } catch (ex) {
                logger.error(ex);
                this._sentry.capture(ex);
                return false;
            }
        });

        this._videoManagerJobMessageConsumeTag = await this._rabbitmqService.consume(VIDEO_JOB_RESULT_QUEUE, async (msg) => {
            try {
                // await this.sendJobFailureNotification(msg as JobFailureMessage);
            } catch (ex) {
                logger.error(ex);
                this._sentry.capture(ex);
            }
            return true;
        });

        this._commandMessageConsumeTag = await this._rabbitmqService.consume(JS_COMMAND_QUEUE, async (msg) => {
            try {
                await this.onCommandMessage(msg as CommandMessage);
                return true;
            } catch (ex) {
                logger.error(ex);
                this._sentry.capture(ex);
                return false;
            }
        });
        this._jobMessageConsumeTag = await this._rabbitmqService.consume(JOB_QUEUE, async (msg) => {
            return await this.removeJobMessageFromQueue(msg);
        });

        this._metaJobMessageConsumeTag = await this._rabbitmqService.consume(META_JOB_QUEUE, async (msg) => {
            return await this.removeJobMessageFromQueue(msg);
        });

        this.checkJobStatus();
    }

    public async stop(): Promise<void> {
        clearTimeout(this._jobStatusCheckerTimerId);
    }

    private async removeJobMessageFromQueue(msg: MQMessage): Promise<boolean> {
        try {
            const jobMessage = msg as JobMessage;
            const job = await this._databaseService.getJobRepository().findOne({ id: jobMessage.jobId });
            if (job.status === JobStatus.Canceled) {
                logger.info('remove canceled job (' + job.id +') from message queue');
                // remove from Message Queue
                return true;
            }
        } catch (ex) {
            logger.error(ex);
            this._sentry.capture(ex);
        }
        return false;
    }

    private async onDownloadMessage(msg: ProcessingRequest): Promise<void> {
        let appliedRule: VideoProcessRule = null;
        let conditionVideoFilePromise: Promise<RemoteFile>;
        let conditionVideoFileDownloadStarted = false;
        const conditionCheckId = randomUUID();
        const getConditionVideoFile = (): Promise<RemoteFile> => {
            if (!conditionVideoFilePromise) {
                conditionVideoFileDownloadStarted = true;
                conditionVideoFilePromise = this.downloadConditionVideoFile(msg, conditionCheckId);
            }
            return conditionVideoFilePromise;
        };
        const rules = await this._databaseService.getVideoProcessRuleRepository().findByBangumiId(msg.bangumiId);

        try {
            if (rules && rules.length > 0) {
                if (rules.length === 1 && rules[0].condition === null && (!rules[0].videoFileId || rules[0].videoFileId === msg.videoId)) {
                    appliedRule = rules[0];
                } else {
                    // take the first matched condition as the rule is already returned as higher priority first.
                    for (const rule of rules) {
                        if (rule.videoFileId && msg.videoId && rule.videoFileId === msg.videoId) {
                            appliedRule = rule;
                            break;
                        }
                    }
                    if (!appliedRule) {
                        // check all bangumi wide rule, we need to exclude video file specified rules
                        // since checkConditionMatch will return true for any rule.condition is none
                        // see: https://github.com/irohalab/mira-video-manager/issues/57
                        for (const rule of rules) {
                            if (!rule.videoFileId && await this.checkConditionMatch(rule.condition, msg, getConditionVideoFile)) {
                                appliedRule = rule;
                                break;
                            }
                        }
                    }
                }
            }
        } finally {
            if (conditionVideoFileDownloadStarted) {
                await this._fileManageService.cleanUpFiles(conditionCheckId);
            }
        }

        // preprocess actions of the rule
        await this.dispatchJob(appliedRule, msg);
    }

    private async onCommandMessage(msg: CommandMessage): Promise<boolean> {
        let job: Job;
        const jobRepo = this._databaseService.getJobRepository();
        switch (msg.command) {
            case CMD_CANCEL:
                job = await jobRepo.findOne({ id: msg.jobId });
                if (job && job.status === JobStatus.Queueing || job.status === JobStatus.Pause) {
                    job.status = JobStatus.Canceled;
                    await jobRepo.save(job);
                }
                break;
            case CMD_RESUME:
                job = await jobRepo.findOne({ id: msg.jobId });
                if (job && job.status === JobStatus.Pause) {
                    job.status = JobStatus.Queueing;
                    await jobRepo.save(job);
                    await this._rabbitmqService.publish(JOB_EXCHANGE, NORMAL_JOB_KEY, job.jobMessage);
                }
                break;
            default:
                logger.info(`${msg.command} command received, but not processed.`);
        }
        return true;
    }

    private async checkConditionMatch(condition: string,
                                      msg: DownloadMQMessage,
                                      getConditionVideoFile: () => Promise<RemoteFile>): Promise<boolean> {
        if (!condition) {
            return true;
        }
        try {
            let conditionParser = new ConditionParser(condition, msg.videoFile, msg.otherFiles);
            await conditionParser.tokenCheck();
            if (ConditionParser.requiresVideoInfo(condition)) {
                conditionParser = new ConditionParser(condition, await getConditionVideoFile(), msg.otherFiles);
            }
            return await conditionParser.evaluate();
        } catch (e) {
            logger.error(e);
            this._sentry.capture(e);
            return false;
        }
    }

    private async downloadConditionVideoFile(msg: DownloadMQMessage, conditionCheckId: string): Promise<RemoteFile> {
        const videoFile = new RemoteFile();
        videoFile.filename = msg.videoFile.filename;
        videoFile.fileLocalPath = await this._fileManageService.downloadFile(
            msg.videoFile,
            msg.downloadManagerId,
            conditionCheckId
        );
        return videoFile;
    }

    /**
     * create a new job with job message, Job entity must have default PK before save to database.
     * @param msg
     * @private
     */
    private async newJob(msg: JobMessage): Promise<void> {
        const job = new Job();
        msg.jobId = job.id;
        job.jobMessage = msg;
        job.jobMessageId = msg.id;
        job.status = msg.retranslationError ? JobStatus.UnrecoverableError : JobStatus.Queueing;
        job.createTime = new Date();
        job.actionMap = msg.actions ?? null;
        await this._databaseService.getJobRepository().save(job);
    }

    private async dispatchJob(appliedRule: VideoProcessRule, msg: ProcessingRequest): Promise<void> {
        const jobMessage = new JobMessage();
        jobMessage.id = randomUUID();
        jobMessage.bangumiId = msg.bangumiId;
        jobMessage.itemId = msg.itemId;
        jobMessage.subItemId = msg.subItemId;
        jobMessage.videoId = msg.videoId;
        jobMessage.videoFile = msg.videoFile;
        jobMessage.otherFiles = msg.otherFiles;
        jobMessage.fileMapping = msg.fileMapping;
        jobMessage.downloadAppId = msg.downloadManagerId;
        jobMessage.downloadTaskId = msg.downloadTaskId;
        if (msg.operation === 'retranslate') {
            jobMessage.operation = msg.operation;
            jobMessage.requestId = msg.id;
            jobMessage.targetSubtitleLanguage = msg.targetSubtitleLanguage;
            jobMessage.jobType = JobType.NORMAL_JOB;
            if (!appliedRule?.useAgent || appliedRule.agentConfig?.allowAiTranslation !== true ||
                translationLanguage(appliedRule.agentConfig.targetSubtitleLanguage) !== msg.targetSubtitleLanguage) {
                jobMessage.retranslationError = 'The applicable rule must allow AI translation for the selected language.';
                logger.warn({videoId: msg.videoId, ruleId: appliedRule?.id}, jobMessage.retranslationError);
                await this.newJob(jobMessage);
                return;
            }
        }
        if (appliedRule) {
            logger.info({message: 'condition matched', video_id: msg.videoId, ruleId: appliedRule.id});
            jobMessage.jobType = JobType.NORMAL_JOB;
            if (appliedRule.useAgent) {
                jobMessage.useAgent = true;
                jobMessage.agentConfig = appliedRule.agentConfig ?? {};
                jobMessage.actions = null;
            } else {
                jobMessage.useAgent = false;
                jobMessage.agentConfig = null;
                jobMessage.actions = appliedRule.actions;
            }
        } else {
            logger.info({message: 'no condition matched', video_id: msg.videoId, video_file: msg.videoFile});
            const validateAction = new ValidateAction();
            jobMessage.useAgent = false;
            jobMessage.agentConfig = null;
            jobMessage.actions = {[validateAction.id]: validateAction};
            jobMessage.jobType = JobType.META_JOB;
        }

        await this.newJob(jobMessage);
        const published = await this._rabbitmqService.publish(JOB_EXCHANGE, appliedRule ? NORMAL_JOB_KEY : META_JOB_KEY, jobMessage);
        if (!published) {
            throw new Error(`Failed to dispatch job ${jobMessage.jobId}`);
        }
        logger.info('dispatched job ' + jobMessage.id);
    }

    private checkJobStatus(): void {
        logger.info('start to check job status');
        this._jobStatusCheckerTimerId = setTimeout(async () => {
            await this.doCheckJobStatus();
            this.checkJobStatus();
        }, JOB_STATUS_CHECK_INTERVAL);
    }

    // check for unfinished jobs (not include meta jobs)
    private async doCheckJobStatus(): Promise<void> {
        const jobRepo = this._databaseService.getJobRepository();
        const baseMaxMinutes = this._configManager.maxJobProcessTime();
        const extraAgentMinutes = this._configManager.llmConfig?.()?.agentExtraJobProcessMinutes ?? 0;
        const agentCutoffMs = Date.now() - ((baseMaxMinutes + extraAgentMinutes) * 60 * 1000);
        const candidates = await jobRepo.getUnfinishedJobs(baseMaxMinutes);
        const unfinishedRunningJobs = candidates.filter((job) => {
            if (job.jobMessage?.useAgent && extraAgentMinutes > 0 && job.startTime) {
                return new Date(job.startTime).getTime() < agentCutoffMs;
            }
            return true;
        });
        // cancel and reschedule jobs
        for (const job of unfinishedRunningJobs) {
            const cmd = new CommandMessage();
            cmd.command = CMD_CANCEL;
            cmd.jobId = job.id;
            await this._rabbitmqService.publish(VIDEO_MANAGER_EXCHANGE, VIDEO_MANAGER_COMMAND, cmd);
        }

        await sleep(this._cancelGraceDelayMs);

        for (const job of unfinishedRunningJobs) {
            const jobMessage = Object.assign({}, job.jobMessage);
            jobMessage.id = randomUUID();
            await this.newJob(jobMessage);
            await this._rabbitmqService.publish(JOB_EXCHANGE, NORMAL_JOB_KEY, jobMessage);
        }
    }
}