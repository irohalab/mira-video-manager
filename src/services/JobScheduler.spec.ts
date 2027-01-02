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

import test from 'ava';
import 'reflect-metadata';
import { join } from 'path';
import { DOWNLOAD_MESSAGE_QUEUE, DownloadMQMessage, MQMessage, RabbitMQService, RemoteFile } from '@irohalab/mira-shared';
import { JobScheduler } from '../JobScheduler';
import { VideoProcessRule } from '../entity/VideoProcessRule';
import { JobType } from '../domains/JobType';
import { JobStatus } from '../domains/JobStatus';
import { JobMessage } from '../domains/JobMessage';
import { FakeConfigManager } from '../test-helpers/FakeConfigManager';
import { FakeDatabaseService } from '../test-helpers/FakeDatabaseService';
import { FakeSentry } from '../test-helpers/FakeSentry';
import { Job } from '../entity/Job';

test('retranslation respects the winning rule and never falls back to a manual or metadata job', async t => {
    const db = new FakeDatabaseService();
    const fallback = Object.assign(new VideoProcessRule(), {
        useAgent: true, agentConfig: { allowAiTranslation: true, translationPrompt: 'latest' }
    });
    const override = Object.assign(new VideoProcessRule(), { videoFileId: 'video', useAgent: false });
    let rules = [fallback, override];
    db.getVideoProcessRuleRepository().findByBangumiId = async () => rules;
    const jobs: Job[] = [];
    db.getJobRepository().save = async job => {
        if (!Array.isArray(job)) {
            jobs.push(job);
        }
        return job;
    };
    const published: JobMessage[] = [];
    let receive: (message: MQMessage) => Promise<boolean>;
    const mq: RabbitMQService = {
        initConsumer: async () => undefined, initPublisher: async () => undefined,
        consume: async (queue, callback) => {
            if (queue === DOWNLOAD_MESSAGE_QUEUE) {
                receive = callback;
            }
            return queue;
        },
        publish: async (_, key, message) => {
            t.is(key, 'normal_job');
            published.push(message);
            return true;
        }
    };
    const scheduler = new JobScheduler(new FakeConfigManager(), db, new FakeSentry(), null, mq);
    await scheduler.start();
    t.teardown(() => scheduler.stop());
    const request = Object.assign(new DownloadMQMessage(), {
        id: 'request', videoId: 'video', bangumiId: 'series', operation: 'retranslate' as const,
        targetSubtitleLanguage: 'zh-Hans', otherFiles: [Object.assign(new RemoteFile(), {filename: 'source.srt'})]
    });
    t.true(await receive(request));
    rules = [];
    t.true(await receive(request));
    rules = [fallback];
    request.targetSubtitleLanguage = 'ja';
    t.true(await receive(request));
    t.true(jobs.every(job => job.status === JobStatus.UnrecoverableError && !!job.jobMessage.retranslationError));
    t.is(jobs.length, 3);
    t.is(published.length, 0);
    request.targetSubtitleLanguage = 'zh-Hans';
    t.true(await receive(request));
    t.is(published.length, 1);
    t.like(published[0], {
        operation: 'retranslate', requestId: 'request', jobType: JobType.NORMAL_JOB, useAgent: true,
        actions: null, agentConfig: fallback.agentConfig, otherFiles: request.otherFiles
    });
});

test('reuse and clean up a local video while matching metadata rules', async t => {
    const selectedActions = {selected: {}} as any;
    const firstRule = new VideoProcessRule();
    firstRule.condition = 'video_container.videoStreamCount() === 99';
    firstRule.actions = {};
    const secondRule = new VideoProcessRule();
    secondRule.condition = 'video_container.videoStreamCount() > 0';
    secondRule.actions = selectedActions;
    const savedJobs = [];
    const publishedMessages = [];
    let downloadCount = 0;
    let cleanupCount = 0;
    let downloadMessageId: string;
    let cleanupMessageId: string;
    const databaseService = {
        getVideoProcessRuleRepository: () => ({
            findByBangumiId: async () => [firstRule, secondRule]
        }),
        getJobRepository: () => ({
            save: async job => savedJobs.push(job)
        })
    };
    const fileManageService = {
        downloadFile: async (_remoteFile, _appId, messageId) => {
            downloadCount++;
            downloadMessageId = messageId;
            return join(__dirname, '../../tests/test-video-1.mp4');
        },
        cleanUpFiles: async messageId => {
            cleanupCount++;
            cleanupMessageId = messageId;
        }
    };
    const rabbitmqService = {
        publish: async (_exchange, _key, payload) => {
            publishedMessages.push(payload);
            return true;
        }
    };
    const scheduler = new JobScheduler(
        {} as any,
        databaseService as any,
        {capture: () => undefined} as any,
        fileManageService as any,
        rabbitmqService as any
    );
    const message = new DownloadMQMessage();
    message.id = 'download-message';
    message.bangumiId = 'bangumi';
    message.downloadManagerId = 'download-manager';
    message.videoId = 'video';
    message.videoFile = new RemoteFile();
    message.videoFile.filename = 'test-video-1.mp4';
    message.videoFile.fileUri = 's3://internal-download-files/test-video-1.mp4';
    message.otherFiles = [];

    await (scheduler as any).onDownloadMessage(message);

    t.is(downloadCount, 1);
    t.is(cleanupCount, 1);
    t.is(cleanupMessageId, downloadMessageId);
    t.is(savedJobs.length, 1);
    t.is(savedJobs[0].jobMessage.jobType, JobType.NORMAL_JOB);
    t.is(savedJobs[0].jobMessage.actions, selectedActions);
    t.false(savedJobs[0].jobMessage.useAgent);
    t.is(publishedMessages.length, 1);
});

test('dispatches NORMAL_JOB with useAgent=true, agentConfig, and actions=null when agent rule matches', async t => {
    const agentRule = new VideoProcessRule();
    agentRule.useAgent = true;
    agentRule.actions = null;
    agentRule.agentConfig = {
        requirement: 'Convert with Simplified Chinese subtitles',
        targetSubtitleLanguage: 'zh-Hans',
        subtitleRequired: true
    };
    const savedJobs: any[] = [];
    const published: { key: string; msg: any }[] = [];
    const scheduler = new JobScheduler(
        {} as any,
        {
            getVideoProcessRuleRepository: () => ({
                findByBangumiId: async () => [agentRule]
            }),
            getJobRepository: () => ({
                save: async (job: any) => savedJobs.push(job)
            })
        } as any,
        { capture: () => undefined } as any,
        {} as any,
        {
            publish: async (_exchange: string, key: string, msg: any) => {
                published.push({ key, msg });
                return true;
            }
        } as any
    );

    const message = Object.assign(new DownloadMQMessage(), { itemId: 'item-1', subItemId: 'episode-1' });
    message.id = 'dl-agent-1';
    message.bangumiId = 'bgm-agent';
    message.downloadManagerId = 'dm-1';
    message.videoId = 'vid-1';
    message.videoFile = Object.assign(new RemoteFile(), { filename: 'ep01.mkv', fileUri: 's3://dl/ep01.mkv' });
    message.otherFiles = [];

    await (scheduler as any).onDownloadMessage(message);

    t.is(savedJobs.length, 1);
    t.is(savedJobs[0].actionMap, null);
    t.is(savedJobs[0].jobMessage.jobType, JobType.NORMAL_JOB);
    t.true(savedJobs[0].jobMessage.useAgent);
    t.is(savedJobs[0].jobMessage.actions, null);
    t.deepEqual(savedJobs[0].jobMessage.agentConfig, agentRule.agentConfig);
    t.is(published.length, 1);
    t.is(published[0].key, 'normal_job');
    t.is(published[0].msg.itemId, 'item-1');
    t.is(published[0].msg.subItemId, 'episode-1');
});

test('doCheckJobStatus grants agentExtraJobProcessMinutes grace time to running agent jobs', async t => {
    const now = Date.now();
    const recentAgentJob = {
        id: 'job-agent-within-grace',
        startTime: new Date(now - 15 * 60 * 1000),
        jobMessage: { id: 'm1', useAgent: true }
    };
    const expiredStaticJob = {
        id: 'job-static-expired',
        startTime: new Date(now - 15 * 60 * 1000),
        jobMessage: { id: 'm2', useAgent: false, actions: { a: {} } }
    };
    const canceledJobIds: string[] = [];
    const savedNewJobs: any[] = [];
    const scheduler = new JobScheduler(
        {
            maxJobProcessTime: () => 10,
            llmConfig: () => ({ agentExtraJobProcessMinutes: 15 })
        } as any,
        {
            getJobRepository: () => ({
                getUnfinishedJobs: async () => [recentAgentJob, expiredStaticJob],
                save: async (job: any) => savedNewJobs.push(job)
            })
        } as any,
        { capture: () => undefined } as any,
        {} as any,
        {
            publish: async (_ex: string, _key: string, payload: any) => {
                if (payload.command === 'cancel') {
                    canceledJobIds.push(payload.jobId);
                }
            }
        } as any
    );
    (scheduler as any)._cancelGraceDelayMs = 1;
    await (scheduler as any).doCheckJobStatus();

    t.deepEqual(canceledJobIds, ['job-static-expired']);
    t.is(savedNewJobs.length, 1);
});