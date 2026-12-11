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

/* tslint:disable:no-string-literal */
import test from 'ava';
import 'reflect-metadata';
import { Container, interfaces } from 'inversify';
import { ConfigManager } from '../utils/ConfigManager';
import { Sentry, TYPES } from '@irohalab/mira-shared';
import { FakeConfigManager } from '../test-helpers/FakeConfigManager';
import { DatabaseService } from '../services/DatabaseService';
import { FakeDatabaseService } from '../test-helpers/FakeDatabaseService';
import { TYPES_VM } from '../TYPES';
import { VertexManager } from './VertexManager';
import { FakeVertexManager } from '../test-helpers/FakeVertexManager';
import { JobStatus } from '../domains/JobStatus';
import { createJob, projectRoot } from '../test-helpers/helpers';
import { join } from 'path';
import { JobManager } from './JobManager';
import { FakeJobRepository } from '../test-helpers/FakeJobRepository';
import { FakeVertexRepository } from '../test-helpers/FakeVertexRepository';
import { FakeJobMetadataHelper } from '../test-helpers/FakeJobMetadataHelper';
import { JobMetadataHelper } from './JobMetadataHelper';
import { FakeSentry } from '../test-helpers/FakeSentry';
import { FileManageService } from '../services/FileManageService';
import { AgentPlanningError } from '../agent/AgentPlanningError';
import { ConversionPlanningAgent } from '../agent/ConversionPlanningAgent';
import { EventEmitter } from 'events';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { AgentLogController } from '../api-service/socket-controller/AgentLogController';
import { Action } from '../domains/Action';
import { ValidateAction } from '../domains/ValidateAction';

type Cxt = { container: Container };

test.beforeEach((t) => {
    const context = t.context as Cxt;
    const container = new Container({ autoBindInjectable: true });
    context.container = container;
    container.bind<ConfigManager>(TYPES.ConfigManager).to(FakeConfigManager).inSingletonScope();
    container.bind<DatabaseService>(TYPES.DatabaseService).to(FakeDatabaseService).inSingletonScope();
    container.bind<VertexManager>(TYPES_VM.VertexManager).to(FakeVertexManager);
    container.bind<JobManager>(JobManager).toSelf();
    container.bind<interfaces.Factory<VertexManager>>(TYPES_VM.VertexManagerFactory).toAutoFactory<VertexManager>(FakeVertexManager);
    container.bind<JobMetadataHelper>(TYPES_VM.JobMetadataHelper).to(FakeJobMetadataHelper).inSingletonScope();
    container.bind<Sentry>(TYPES.Sentry).to(FakeSentry);
    const configManager = container.get<ConfigManager>(TYPES.ConfigManager);
    (configManager as FakeConfigManager).profilePath = join(projectRoot, 'temp/job-manager');
});

test.afterEach(async (t) => {
    const context = t.context as Cxt;
    const container = context.container;
    const dbService = container.get<DatabaseService>(TYPES.DatabaseService);
    const jobRepo = dbService.getJobRepository() as FakeJobRepository;
    jobRepo.reset();
    const vxRepo = dbService.getVertexRepository() as FakeVertexRepository;
    vxRepo.reset();
});

test.serial('Should run the job and manage lifecycle of a job', async (t) => {
    const context = t.context as Cxt;
    const container = context.container;
    const configManager = container.get<ConfigManager>(TYPES.ConfigManager);
    const dbService = container.get<DatabaseService>(TYPES.DatabaseService);
    const jm = container.get<JobManager>(JobManager);
    const jobExecutorId = await configManager.jobExecutorId();
    const job = createJob(jobExecutorId, JobStatus.Queueing);
    const jobRepo = dbService.getJobRepository();
    await jobRepo.save(job);

    await jm.start(job.id, await configManager.jobExecutorId(), false);
    const vx = jm['_vm'] as FakeVertexManager;
    t.truthy(vx._job, '_job should not null after jm start');
    t.true(vx.vxCreated, 'vertices should be created by calling VertexManager.createAllVertices(job)');
    t.true(vx._job.status === JobStatus.Running, '_job.status should be JobStatus.Running');

    await new Promise((resolve, reject) => {
        jm.events.on(JobManager.EVENT_JOB_FINISHED, (jobId: string) => {
            t.pass('after job finished, this event should be emitted');
            resolve(true);
        });
        jm.events.on(JobManager.EVENT_JOB_FAILED, (jobId: string) => {
            reject('Job Failed');
        });
        vx.completeAllVertices();
    });
    const jobUpdated = await jobRepo.findOne({id: job.id});
    t.true(jobUpdated.status === JobStatus.Finished, 'job status should be JobStatus.Finished after job is complete');
    t.plan(5);
});

test.serial('Should set the job to UnrecoverableError status after vertex fail', async (t) => {
    const context = t.context as Cxt;
    const container = context.container;
    const configManager = container.get<ConfigManager>(TYPES.ConfigManager);
    const dbService = container.get<DatabaseService>(TYPES.DatabaseService);
    const jm = container.get<JobManager>(JobManager);
    const jobExecutorId = await configManager.jobExecutorId();
    const job = createJob(jobExecutorId, JobStatus.Queueing);
    const jobRepo = dbService.getJobRepository();
    await jobRepo.save(job);

    await jm.start(job.id, await configManager.jobExecutorId(), false);
    const vx = jm['_vm'] as FakeVertexManager;
    t.truthy(vx._job, '_job should not null after jm start');
    t.true(vx._job.status === JobStatus.Running, '_job.status should be JobStatus.Running');

    await new Promise((resolve, reject) => {
        jm.events.on(JobManager.EVENT_JOB_FINISHED, (jobId: string) => {
            reject(false);
        });
        jm.events.on(JobManager.EVENT_JOB_FAILED, (jobId: string) => {
            t.pass('after job failed, this event should be emitted');
            resolve(true);
        });
        vx.failAnyVertex();
    });
    const jobUpdated = await jobRepo.findOne({id: job.id});
    t.true(jobUpdated.status === JobStatus.UnrecoverableError, 'job status should be JobStatus.UnrecoverableError after job is complete');
    t.plan(4);
});

test.serial('Should call VertexManager.cancelVertices() when cancelling job', async (t) => {
    const context = t.context as Cxt;
    const container = context.container;
    const configManager = container.get<ConfigManager>(TYPES.ConfigManager);
    const dbService = container.get<DatabaseService>(TYPES.DatabaseService);
    const jm = container.get<JobManager>(JobManager);
    const jobExecutorId = await configManager.jobExecutorId();
    const job = createJob(jobExecutorId, JobStatus.Queueing);
    const jobRepo = dbService.getJobRepository();
    await jobRepo.save(job);

    await jm.start(job.id, await configManager.jobExecutorId(), false);
    const vx = jm['_vm'] as FakeVertexManager;
    t.true(vx._job.status === JobStatus.Running, '_job.status should be JobStatus.Running');
    await jm.cancel();
    t.true(vx._job.status === JobStatus.Canceled, '_job.status should be JobStatus.Canceled');
    t.true(vx.vxCanceled, 'VertexManager.cancelVertices() should be called');
});

test.serial('Should finalize job only once when multiple terminal vertices finish concurrently', async (t) => {
    const context = t.context as Cxt;
    const container = context.container;
    const configManager = container.get<ConfigManager>(TYPES.ConfigManager);
    const dbService = container.get<DatabaseService>(TYPES.DatabaseService);
    const metaHelper = container.get<JobMetadataHelper>(TYPES_VM.JobMetadataHelper);
    const jm = container.get<JobManager>(JobManager);
    const jobExecutorId = await configManager.jobExecutorId();
    const job = createJob(jobExecutorId, JobStatus.Queueing);
    const jobRepo = dbService.getJobRepository();
    const vxRepo = dbService.getVertexRepository();
    await jobRepo.save(job);

    let processMetaCount = 0;
    const origProcessMeta = metaHelper.processMetaData.bind(metaHelper);
    metaHelper.processMetaData = async (vertexMap, logger) => {
        processMetaCount++;
        await new Promise(r => setTimeout(r, 20));
        return origProcessMeta(vertexMap, logger);
    };

    const origGetVertexMap = vxRepo.getVertexMap.bind(vxRepo);
    vxRepo.getVertexMap = async (jobId: string) => {
        await new Promise(r => setTimeout(r, 20));
        return origGetVertexMap(jobId);
    };

    await jm.start(job.id, jobExecutorId, false);
    const vx = jm['_vm'] as FakeVertexManager;

    let finishedEventCount = 0;
    await new Promise<void>((resolve, reject) => {
        jm.events.on(JobManager.EVENT_JOB_FINISHED, () => {
            finishedEventCount++;
            setTimeout(resolve, 40);
        });
        jm.events.on(JobManager.EVENT_JOB_FAILED, reject);
        // Simulate two terminal vertices finishing nearly simultaneously across async DB reads
        vx.completeAllVertices();
        vx.completeAllVertices();
    });

    t.is(processMetaCount, 1);
    t.is(finishedEventCount, 1);
});

test.serial('Should immediately stop VertexManager and emit failure once when vertex fails', async (t) => {
    const context = t.context as Cxt;
    const container = context.container;
    const configManager = container.get<ConfigManager>(TYPES.ConfigManager);
    const dbService = container.get<DatabaseService>(TYPES.DatabaseService);
    const jm = container.get<JobManager>(JobManager);
    const jobExecutorId = await configManager.jobExecutorId();
    const job = createJob(jobExecutorId, JobStatus.Queueing);
    await dbService.getJobRepository().save(job);

    await jm.start(job.id, jobExecutorId, false);
    const vx = jm['_vm'] as FakeVertexManager;

    let failEventCount = 0;
    await new Promise<void>((resolve) => {
        jm.events.on(JobManager.EVENT_JOB_FAILED, () => {
            failEventCount++;
            setTimeout(resolve, 30);
        });
        vx.failAnyVertex();
        vx.failAnyVertex();
    });

    t.true(vx.vxCanceled, 'VertexManager.stop() should be called immediately on vertex failure');
    t.is(failEventCount, 1);
});

test.serial('Should not start VertexManager if job is canceled while prepareFiles is downloading', async (t) => {
    const context = t.context as Cxt;
    const container = context.container;
    const configManager = container.get<ConfigManager>(TYPES.ConfigManager);
    const dbService = container.get<DatabaseService>(TYPES.DatabaseService);
    const fileManager = container.get<FileManageService>(FileManageService);
    let releaseDownload: () => void;
    const downloadGate = new Promise<void>((resolve) => {
        releaseDownload = resolve;
    });
    fileManager.checkExists = async () => false;
    fileManager.downloadFile = async () => {
        await downloadGate;
        return '';
    };
    container.rebind<FileManageService>(FileManageService).toConstantValue(fileManager);

    const jm = container.get<JobManager>(JobManager);
    const jobExecutorId = await configManager.jobExecutorId();
    const job = createJob(jobExecutorId, JobStatus.Queueing);
    await dbService.getJobRepository().save(job);

    const startPromise = jm.start(job.id, jobExecutorId, false);
    await new Promise(r => setTimeout(r, 20));
    await jm.cancel();
    releaseDownload();
    await startPromise;

    const vx = jm['_vm'] as FakeVertexManager;
    t.falsy(vx._job, 'VertexManager.start() should not be called after job was canceled during prepareFiles');
});

test.serial('Should not overwrite Canceled or Pause job status when a late EVENT_VERTEX_FAIL arrives', async (t) => {
    const context = t.context as Cxt;
    const container = context.container;
    const configManager = container.get<ConfigManager>(TYPES.ConfigManager);
    const dbService = container.get<DatabaseService>(TYPES.DatabaseService);
    const jobRepo = dbService.getJobRepository();
    const jobExecutorId = await configManager.jobExecutorId();

    const pausedJob = createJob(jobExecutorId, JobStatus.Queueing);
    await jobRepo.save(pausedJob);
    const jmPause = container.get<JobManager>(JobManager);
    let failEmitted = false;
    jmPause.events.on(JobManager.EVENT_JOB_FAILED, () => {
        failEmitted = true;
    });
    await jmPause.start(pausedJob.id, jobExecutorId, false);
    const vxPause = jmPause['_vm'] as FakeVertexManager;
    await jmPause.pause();
    vxPause.failAnyVertex();
    await new Promise(r => setTimeout(r, 20));
    const savedPaused = await jobRepo.findOne({ id: pausedJob.id });
    t.is(savedPaused.status, JobStatus.Pause);
    t.false(failEmitted);

    const canceledJob = createJob(jobExecutorId, JobStatus.Queueing);
    await jobRepo.save(canceledJob);
    const jmCancel = container.get<JobManager>(JobManager);
    jmCancel.events.on(JobManager.EVENT_JOB_FAILED, () => {
        failEmitted = true;
    });
    await jmCancel.start(canceledJob.id, jobExecutorId, false);
    const vxCancel = jmCancel['_vm'] as FakeVertexManager;
    await jmCancel.cancel();
    vxCancel.failAnyVertex();
    await new Promise(r => setTimeout(r, 20));
    const savedCanceled = await jobRepo.findOne({ id: canceledJob.id });
    t.is(savedCanceled.status, JobStatus.Canceled);
    t.false(failEmitted);
});

test.serial('Agent job downloads files first, invokes ConversionPlanningAgent, persists actionMap, and skips planning on resume', async (t) => {
    const context = t.context as Cxt;
    const container = context.container;
    const configManager = container.get<ConfigManager>(TYPES.ConfigManager);
    const dbService = container.get<DatabaseService>(TYPES.DatabaseService);
    const jobRepo = dbService.getJobRepository();
    const jobExecutorId = await configManager.jobExecutorId();

    const callOrder: string[] = [];
    const fileManager = container.get<FileManageService>(FileManageService);
    fileManager.checkExists = async () => false;
    fileManager.downloadFile = async (rf) => {
        callOrder.push(`download:${rf.filename}`);
        return `/tmp/${rf.filename}`;
    };
    container.rebind<FileManageService>(FileManageService).toConstantValue(fileManager);

    const plannedAct = new Action();
    let planCalls = 0;
    const fakeAgent: ConversionPlanningAgent = {
        plan: async () => {
            planCalls++;
            callOrder.push('plan');
            return {
                actionMap: { [plannedAct.id]: plannedAct },
                turnsUsed: 2,
                summary: 'Planned 1 action'
            };
        }
    };
    container.bind<ConversionPlanningAgent>(TYPES_VM.ConversionPlanningAgent).toConstantValue(fakeAgent);

    const job = createJob(jobExecutorId, JobStatus.Queueing);
    job.actionMap = null;
    job.jobMessage.useAgent = true;
    job.jobMessage.actions = null;
    job.jobMessage.agentConfig = { targetSubtitleLanguage: 'zh-Hans' };
    await jobRepo.save(job);

    const jm = container.get<JobManager>(JobManager);
    await jm.start(job.id, jobExecutorId, false);
    const vx = jm['_vm'] as FakeVertexManager;

    t.deepEqual(callOrder, [
        'download:test-video-2.mkv',
        'download:test-video-2.ass',
        'plan'
    ]);
    t.is(planCalls, 1);
    t.true(vx.vxCreated);
    const persisted = await jobRepo.findOne({ id: job.id });
    t.truthy(persisted.actionMap?.[plannedAct.id]);

    // Pause and resume: planning agent must NOT be invoked a second time
    await jm.pause();
    const jmResume = container.get<JobManager>(JobManager);
    await jmResume.start(job.id, jobExecutorId, true);
    t.is(planCalls, 1);
});

test.serial('Agent job marks UnrecoverableError on AgentPlanningError and preserves Canceled when canceled during planning', async (t) => {
    const context = t.context as Cxt;
    const container = context.container;
    const configManager = container.get<ConfigManager>(TYPES.ConfigManager);
    const dbService = container.get<DatabaseService>(TYPES.DatabaseService);
    const jobRepo = dbService.getJobRepository();
    const jobExecutorId = await configManager.jobExecutorId();

    const fileManager = container.get<FileManageService>(FileManageService);
    fileManager.checkExists = async () => true;
    container.rebind<FileManageService>(FileManageService).toConstantValue(fileManager);

    // 1) Explicit AgentPlanningError -> UnrecoverableError + EVENT_JOB_FAILED
    container.bind<ConversionPlanningAgent>(TYPES_VM.ConversionPlanningAgent).toConstantValue({
        plan: async () => {
            throw new AgentPlanningError('MISSING_REQUIRED_STREAM', 'No Chinese subtitle stream found');
        }
    });
    const failJob = createJob(jobExecutorId, JobStatus.Queueing);
    failJob.actionMap = null;
    failJob.jobMessage.useAgent = true;
    failJob.jobMessage.actions = null;
    await jobRepo.save(failJob);

    const jmFail = container.get<JobManager>(JobManager);
    let failedJobId: string | null = null;
    jmFail.events.on(JobManager.EVENT_JOB_FAILED, (id: string) => {
        failedJobId = id;
    });
    await jmFail.start(failJob.id, jobExecutorId, false);
    t.is(failedJobId, failJob.id);
    t.is((await jobRepo.findOne({ id: failJob.id })).status, JobStatus.UnrecoverableError);

    // 2) Cancel during planning -> Canceled without EVENT_JOB_FAILED
    let releasePlan: () => void;
    let signalAborted = false;
    const planGate = new Promise<void>((resolve) => {
        releasePlan = resolve;
    });
    container.rebind<ConversionPlanningAgent>(TYPES_VM.ConversionPlanningAgent).toConstantValue({
        plan: async ({ signal }) => {
            signal?.addEventListener('abort', () => {
                signalAborted = true;
                releasePlan();
            });
            await planGate;
            throw new Error('Aborted');
        }
    });
    const cancelJob = createJob(jobExecutorId, JobStatus.Queueing);
    cancelJob.actionMap = null;
    cancelJob.jobMessage.useAgent = true;
    cancelJob.jobMessage.actions = null;
    await jobRepo.save(cancelJob);

    const jmCancel = container.get<JobManager>(JobManager);
    let cancelFailedEmitted = false;
    jmCancel.events.on(JobManager.EVENT_JOB_FAILED, () => {
        cancelFailedEmitted = true;
    });
    const startPromise = jmCancel.start(cancelJob.id, jobExecutorId, false);
    await new Promise((r) => setTimeout(r, 20));
    await jmCancel.cancel();
    await startPromise;

    t.true(signalAborted);
    t.false(cancelFailedEmitted);
    t.is((await jobRepo.findOne({ id: cancelJob.id })).status, JobStatus.Canceled);

    // 3) Pause during planning then resume resets agent-log.json so live WebSocket tailing streams resumed attempt
    const logTmpDir = await mkdtemp(join(tmpdir(), 'mira-jm-agentlog-'));
    const origJobLogPath = configManager.jobLogPath.bind(configManager);
    configManager.jobLogPath = () => logTmpDir;
    try {
        let attempt = 0;
        let releasePausedAttempt: () => void;
        const pausedGate = new Promise<void>((resolve) => {
            releasePausedAttempt = resolve;
        });
        container.rebind<ConversionPlanningAgent>(TYPES_VM.ConversionPlanningAgent).toConstantValue({
            plan: async ({ signal, onStreamEvent }) => {
                attempt++;
                if (attempt === 1) {
                    await onStreamEvent?.({
                        type: 'start',
                        timestamp: new Date().toISOString(),
                        model: 'gpt-6-luna',
                        initialPrompt: 'attempt-1'
                    });
                    signal?.addEventListener('abort', () => releasePausedAttempt());
                    await pausedGate;
                    throw new Error('Paused');
                }
                await onStreamEvent?.({
                    type: 'start',
                    timestamp: new Date().toISOString(),
                    model: 'gpt-6-luna',
                    initialPrompt: 'attempt-2'
                });
                await onStreamEvent?.({
                    type: 'finish',
                    timestamp: new Date().toISOString(),
                    status: 'succeeded',
                    summary: 'resumed-ok'
                });
                const valAct = new ValidateAction();
                valAct.id = 'v_val';
                return {
                    actionMap: { v_val: valAct },
                    turnsUsed: 1,
                    summary: 'resumed-ok'
                };
            }
        });

        const pauseResumeJob = createJob(jobExecutorId, JobStatus.Queueing);
        pauseResumeJob.actionMap = null;
        pauseResumeJob.jobMessage.useAgent = true;
        pauseResumeJob.jobMessage.actions = null;
        await jobRepo.save(pauseResumeJob);

        const jmFirst = container.get<JobManager>(JobManager);
        const firstRun = jmFirst.start(pauseResumeJob.id, jobExecutorId, false);
        await new Promise((r) => setTimeout(r, 30));
        await jmFirst.pause();
        await firstRun;
        t.is((await jobRepo.findOne({ id: pauseResumeJob.id })).status, JobStatus.Pause);

        // Resume the paused job and stream attempt-2 live via AgentLogController while Running
        const sessionId = await dbService.getSessionRepository().newSession();
        let releaseSecondAttempt: () => void;
        const secondAttemptGate = new Promise<void>((resolve) => {
            releaseSecondAttempt = resolve;
        });
        container.rebind<ConversionPlanningAgent>(TYPES_VM.ConversionPlanningAgent).toConstantValue({
            plan: async ({ onStreamEvent }) => {
                await onStreamEvent?.({
                    type: 'start',
                    timestamp: new Date().toISOString(),
                    model: 'gpt-6-luna',
                    initialPrompt: 'attempt-2'
                });
                await secondAttemptGate;
                await onStreamEvent?.({
                    type: 'finish',
                    timestamp: new Date().toISOString(),
                    status: 'succeeded',
                    summary: 'resumed-ok'
                });
                const valAct = new ValidateAction();
                valAct.id = 'v_val';
                return {
                    actionMap: { v_val: valAct },
                    turnsUsed: 1,
                    summary: 'resumed-ok'
                };
            }
        });

        const jmSecond = container.get<JobManager>(JobManager);
        const secondRun = jmSecond.start(pauseResumeJob.id, jobExecutorId, true);
        await new Promise((r) => setTimeout(r, 30));

        const liveSocket = Object.assign(new EventEmitter(), {
            disconnected: false,
            disconnect() {
                this.disconnected = true;
                this.emit('disconnect', 'server disconnect');
            }
        });
        const streamed: any[] = [];
        const streamDone = new Promise<void>((resolve, reject) => {
            liveSocket.on('log:line', (line: string) => streamed.push(JSON.parse(line)));
            liveSocket.on('log:line_end', () => resolve());
            liveSocket.on('error', reject);
        });
        const agentLogCtrl = new AgentLogController(dbService, configManager);
        const ctrlPromise = agentLogCtrl.message(liveSocket as any, { jobId: pauseResumeJob.id, sessionId });
        await new Promise((r) => setTimeout(r, 50));
        releaseSecondAttempt!();

        await Promise.all([secondRun, ctrlPromise, streamDone]);

        t.is(streamed.length, 2);
        t.is(streamed[0].initialPrompt, 'attempt-2');
        t.is(streamed[1].summary, 'resumed-ok');

        const rawAgentLog = await readFile(join(logTmpDir, pauseResumeJob.id, 'agent-log.json'), 'utf-8');
        const logEntries = rawAgentLog.trim().split('\n').map((l) => JSON.parse(l));
        t.is(logEntries.filter((e) => e.type === 'start').length, 1);
        t.is(logEntries[0].initialPrompt, 'attempt-2');
    } finally {
        configManager.jobLogPath = origJobLogPath;
        await rm(logTmpDir, { recursive: true, force: true });
    }
});



