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
import { EventEmitter } from 'events';
import { appendFile, mkdir, mkdtemp, rm } from 'fs/promises';
import { Container } from 'inversify';
import { Socket } from 'socket.io';
import { tmpdir } from 'os';
import { join } from 'path';
import { RabbitMQService, Sentry, TYPES } from '@irohalab/mira-shared';
import { DatabaseService } from '../../services/DatabaseService';
import { FakeDatabaseService } from '../../test-helpers/FakeDatabaseService';
import { ConfigManager } from '../../utils/ConfigManager';
import { FakeConfigManager } from '../../test-helpers/FakeConfigManager';
import { FakeSentry } from '../../test-helpers/FakeSentry';
import { API_SERVER, bootstrap } from '../bootstrap';
import { ActionType } from '../../domains/ActionType';
import { JobStatus } from '../../domains/JobStatus';
import { JobMessage } from '../../domains/JobMessage';
import { VertexStatus } from '../../domains/VertexStatus';
import { Job } from '../../entity/Job';
import { Vertex } from '../../entity/Vertex';
import { LOG_END_FLAG, translatorLogPath } from '../../utils/Logger';
import { AgentLogController } from '../socket-controller/AgentLogController';
import { VertexLogController } from '../socket-controller/VertexLogController';
import { earlierSuggestions } from '../../repository/TranslationGuideRepository';
import supertest = require('supertest');

function createApiServer(profilePath?: string) {
    const container = new Container({ autoBindInjectable: true });
    container.bind<ConfigManager>(TYPES.ConfigManager).to(FakeConfigManager).inSingletonScope();
    if (profilePath) {
        container.get<FakeConfigManager>(TYPES.ConfigManager).profilePath = profilePath;
    }
    container.bind<DatabaseService>(TYPES.DatabaseService).to(FakeDatabaseService).inSingletonScope();
    container.bind<Sentry>(TYPES.Sentry).to(FakeSentry).inSingletonScope();
    container.bind<RabbitMQService>(TYPES.RabbitMQService).toConstantValue({
        publish: async () => true
    } as any);
    return { server: bootstrap(container, API_SERVER), container };
}

function closeServer(server: any): Promise<void> {
    return new Promise((resolve) => server.close(() => resolve()));
}

test.serial('manual reprocessing preserves the provider item and episode IDs on the download message', async t => {
    const { server, container } = createApiServer();
    t.teardown(() => closeServer(server));
    const published: unknown[] = [];
    container.get<RabbitMQService>(TYPES.RabbitMQService).publish = async (_exchange, _key, message) => {
        published.push(message);
        return true;
    };
    await supertest(server).post('/rule/video-file').send({
        bangumiId: 'series', videoFileId: 'video', itemId: 'item-1', subItemId: 'episode-1',
        fileUrl: 's3://bucket/video.mkv', filename: 'video.mkv',
        operation: 'retranslate', otherFiles: [{fileUri: 's3://private/original.srt'}]
    }).expect(200);
    t.like(published[0], { bangumiId: 'series', videoId: 'video', itemId: 'item-1', subItemId: 'episode-1', otherFiles: [] });
    t.notRegex(JSON.stringify(published), /retranslate|private/);
});

test.serial('job list and details link the retranslation without exposing its archived script', async t => {
    const { server, container } = createApiServer();
    t.teardown(() => closeServer(server));
    const repo = container.get<DatabaseService>(TYPES.DatabaseService).getJobRepository();
    const job = new Job();
    job.jobMessage = Object.assign(new JobMessage(), {
        operation: 'retranslate' as const, requestId: 'request',
        otherFiles: [{ fileUri: 's3://private/original.srt', filename: 'source.srt' }]
    });
    await repo.save(job);
    repo.listJobs = async () => [job];
    for (const url of ['/job?status=all', `/job/${job.id}`]) {
        const result = await supertest(server).get(url).expect(200);
        t.regex(result.text, /"requestId":"request"/);
        t.notRegex(result.text, /private|original.srt/);
    }
    t.is(job.jobMessage.otherFiles[0].fileUri, 's3://private/original.srt');
});

test.serial('RuleController validates explicit useAgent vs manual actions and returns detailed 400 error messages', async (t) => {
    const { server } = createApiServer();
    try {
        // Manual rule with empty actions -> 400 with detailed message
        const emptyRes = await supertest(server)
            .post('/rule')
            .send({
                name: 'Empty manual rule',
                bangumiId: 'bgm-1',
                useAgent: false,
                actions: {},
                priority: 0
            })
            .expect(400);
        t.is(emptyRes.body.status, 1);
        t.is(emptyRes.body.message, 'actions cannot be empty when useAgent is false');

        // Manual rule with Extract action missing extractorId -> 400 with action id in message
        const noExtractorRes = await supertest(server)
            .post('/rule')
            .send({
                name: 'Missing extractorId',
                bangumiId: 'bgm-1',
                useAgent: false,
                actions: {
                    ext_bad: { id: 'ext_bad', type: ActionType.Extract }
                },
                priority: 0
            })
            .expect(400);
        t.is(noExtractorRes.body.message, 'Extract action "ext_bad" is missing required extractorId');

        // Malformed JS condition expression (esprima syntax Error, not TokenCheckException) -> 400 (never 500)
        const badSyntaxCondRes = await supertest(server)
            .post('/rule')
            .send({
                name: 'Broken condition syntax',
                bangumiId: 'bgm-1',
                condition: 'video_filename === "unterminated',
                useAgent: true,
                agentConfig: {},
                priority: 0
            })
            .expect(400);
        t.regex(badSyntaxCondRes.body.message, /^Invalid rule condition:/);

        // Agent rule without agentConfig object -> 400 with detailed message
        const nullCfgRes = await supertest(server)
            .post('/rule')
            .send({
                name: 'Invalid agent rule',
                bangumiId: 'bgm-1',
                useAgent: true,
                agentConfig: null,
                priority: 0
            })
            .expect(400);
        t.is(nullCfgRes.body.message, 'agentConfig must be a non-null JSON object when useAgent is true');

        // Agent rule with invalid field type -> 400 with detailed message
        const badFieldRes = await supertest(server)
            .post('/rule')
            .send({
                name: 'Bad field',
                bangumiId: 'bgm-1',
                useAgent: true,
                agentConfig: { subtitleRequired: 'yes' },
                priority: 0
            })
            .expect(400);
        t.is(badFieldRes.body.message, 'agentConfig.subtitleRequired must be a boolean');

        // Valid Agent rule -> 200 and forces actions = null
        const createRes = await supertest(server)
            .post('/rule')
            .send({
                name: 'Auto convert zh-Hans',
                bangumiId: 'bgm-1',
                condition: 'video_filename.indexOf("1080p") !== -1',
                useAgent: true,
                actions: { stale: { id: 'stale', type: ActionType.Convert } },
                agentConfig: {
                    requirement: '  Prefer Japanese audio and Simplified Chinese subtitles  ',
                    targetSubtitleLanguage: 'zh-Hans',
                    subtitleRequired: true,
                    preferredAudioLanguage: 'ja'
                },
                priority: 5
            })
            .expect(200);

        t.is(createRes.body.status, 0);
        const created = createRes.body.data;
        t.true(created.useAgent);
        t.is(created.actions, null);
        t.deepEqual(created.agentConfig, {
            requirement: 'Prefer Japanese audio and Simplified Chinese subtitles',
            targetSubtitleLanguage: 'zh-Hans',
            subtitleRequired: true,
            preferredAudioLanguage: 'ja'
        });

        // Switch existing Agent rule back to manual mode via PUT -> clears agentConfig
        const manualActions = {
            ext1: {
                id: 'ext1',
                type: ActionType.Extract,
                extractorId: 'File',
                extractFrom: 'VideoFile',
                extractTarget: 'KeepContainer',
                upstreamActionIds: [],
                downstreamIds: ['conv1']
            },
            conv1: {
                id: 'conv1',
                type: ActionType.Convert,
                profile: 'container_only',
                upstreamActionIds: ['ext1'],
                downstreamIds: []
            }
        };
        const updateRes = await supertest(server)
            .put(`/rule/${created.id}`)
            .send({
                name: 'Manual rule',
                condition: null,
                useAgent: false,
                actions: manualActions,
                agentConfig: { requirement: 'should be cleared' },
                priority: 2
            })
            .expect(200);

        t.false(updateRes.body.data.useAgent);
        t.is(updateRes.body.data.agentConfig, null);
        t.truthy(updateRes.body.data.actions.conv1);
    } finally {
        await closeServer(server);
    }
});

test.serial('Opt-in translation settings round-trip without granting manual actions permission', async t => {
    const { server } = createApiServer();
    try {
        const url = '/rule/bangumi/series-1';
        const config = {
            allowAiTranslation: true, subtitleRequired: true, translationPrompt: 'Use spoken Chinese.',
            translationFormat: 'vtt', targetSubtitleLanguage: 'zh-Hans'
        };
        const rule = { name: 'Translation', bangumiId: 'series-1', useAgent: true, agentConfig: config };
        const { body } = await supertest(server).post('/rule').send(rule).expect(200);
        t.deepEqual(body.data.agentConfig, config);
        const edited = { ...config, translationFormat: 'srt' };
        await supertest(server).put(`/rule/${body.data.id}`).send({ ...rule, agentConfig: edited }).expect(200);
        t.deepEqual((await supertest(server).get(url).expect(200)).body.data[0].agentConfig, edited);
        for (const bad of [{ translationFormat: 'ass' }, { translationPrompt: 'a'.repeat(4001) }, { allowAiTranslation: 1 }]) {
            await supertest(server).post('/rule').send({ ...rule, agentConfig: bad }).expect(400);
        }
        await supertest(server).post('/rule').send({ actions: { t: { id: 't', type: ActionType.TranslateSubtitle } } }).expect(400);
    } finally {
        await closeServer(server);
    }
});

test.serial('Guide revisions, scoped pins, suggestions and decisions are per series and language', async t => {
    const { server, container } = createApiServer();
    try {
        const path = '/rule/bangumi/series-1/translation-guide/zh-Hans';
        const read = async () => (await supertest(server).get(path).expect(200)).body.data;
        const initial = await read();
        t.deepEqual(initial, { revision: 0, prompt: '', approvedTerms: [], suggestions: [] });
        const key = { bangumiId: 'series-1', language: 'zh-Hans' };
        const repo = container.get<DatabaseService>(TYPES.DatabaseService).getTranslationGuideRepository();
        const proposals = ['Watch', 'Cat', 'Tea'].map(source => ({ source, target: '候选', cueIds: ['c1', 'c2'] }));
        await repo.publish(key, 10, proposals);
        await repo.publish(key, 2, proposals.slice(0, 1));
        const proposed = await read();
        t.is(proposed.suggestions.length, 3);
        t.is(earlierSuggestions(proposed, 3)[0].source, 'Watch');
        t.is(earlierSuggestions(proposed, 3).length, 1);
        t.deepEqual(earlierSuggestions(proposed, 2), []);
        t.deepEqual(earlierSuggestions(proposed), []);
        t.deepEqual(proposed.approvedTerms, []);
        const body = {
            revision: proposed.revision, prompt: 'Brief dialogue',
            approvedTerms: [{ source: 'Mike', aliases: ['Michael'], target: '麦克', scope: 'speaker:A' }],
            decisions: proposed.suggestions.map(s => s.source === 'Watch' ? { id: s.id, action: 'correct', target: '守夜人' }
                : { id: s.id, action: s.source === 'Cat' ? 'approve' : 'reject' })
        };
        await supertest(server).put(path).send({ ...body, approvedTerms: [
            ...body.approvedTerms, { source: 'Michael', scope: 'speaker:A', target: '错' }
        ] }).expect(400);
        await supertest(server).put(path).send({ ...body, decisions: [{ id: 'unknown', action: 'approve' }] }).expect(400);
        const saved = (await supertest(server).put(path).send(body).expect(200)).body.data;
        t.is(saved.revision, proposed.revision + 1);
        t.is(saved.approvedTerms.length, 3);
        t.is(saved.approvedTerms.find(term => term.source === 'Watch').target, '守夜人');
        await supertest(server).put(path).send(body).expect(409);
        await repo.publish(key, 10, proposals);
        t.deepEqual(await read(), saved);
        t.deepEqual(saved.suggestions, []);
        t.deepEqual(await repo.get({ ...key, language: 'ja' }), initial);
    } finally {
        await closeServer(server);
    }
});

test('Translator replies stream and replay only for the requested translation vertex and an authenticated session', async t => {
    const cfg = new FakeConfigManager();
    cfg.profilePath = await mkdtemp(join(tmpdir(), 'mira-translator-log-'));
    t.teardown(() => rm(cfg.profilePath, { recursive: true, force: true }));
    const db = new FakeDatabaseService();
    const sessionId = await db.getSessionRepository().newSession();
    const controller = new VertexLogController(db, cfg);
    const vertex = Object.assign(new Vertex(), {
        jobId: 'job', actionType: ActionType.TranslateSubtitle, status: VertexStatus.Running
    });
    await db.getVertexRepository().save(vertex);
    const path = translatorLogPath(cfg.jobLogPath(), vertex.jobId, vertex.id);
    const request = { sessionId, jobId: vertex.jobId, vertexId: vertex.id, translationChat: true };
    const stream = (payload: typeof request) => new Promise<string[]>((resolve, reject) => {
        const lines: string[] = [];
        const socket = Object.assign(new EventEmitter(), { disconnect() { this.emit('disconnect'); } });
        socket.on('log:line', (line: string) => {
            if (JSON.parse(line).msg !== LOG_END_FLAG) {
                lines.push(line);
            }
        });
        socket.on('log:line_end', () => resolve(lines));
        socket.on('error', (message: string) => reject(new Error(message)));
        controller.message(socket as Socket, payload).catch(reject);
    });
    await mkdir(join(cfg.jobLogPath(), vertex.jobId, 'translator'), { recursive: true });
    const reply = JSON.stringify({ stage: 'review', range: 'c1-c4', response: { issues: [], suggestions: [] } });
    const end = JSON.stringify({ msg: LOG_END_FLAG });
    await appendFile(path, `${reply}\n${end}\n`);
    const progress = JSON.stringify({ msg: 'Subtitle review c1-c4' });
    await appendFile(join(cfg.jobLogPath(), vertex.jobId, `vertex-${vertex.id}.json`), `${progress}\n`);
    t.deepEqual(await stream(request), [reply]);
    vertex.status = VertexStatus.Finished;
    t.deepEqual(await stream(request), [reply]);
    t.deepEqual(await stream({ ...request, translationChat: false }), [progress]);
    await t.throwsAsync(() => stream({ ...request, sessionId: 'wrong' }), { message: /session/ });
    await t.throwsAsync(() => stream({ ...request, jobId: 'wrong' }), { message: /vertex/ });
    vertex.actionType = ActionType.Convert;
    await t.throwsAsync(() => stream(request), { message: /vertex/ });
});

test.serial('AgentLogController streams NDJSON planning events in real time while Running and replays Finished logs', async (t) => {
    const tmpProfile = await mkdtemp(join(tmpdir(), 'mira-agent-socket-'));
    try {
        const cfg = new FakeConfigManager();
        cfg.profilePath = tmpProfile;
        const db = new FakeDatabaseService();
        const sessionId = await db.getSessionRepository().newSession();
        const controllerInstance = new AgentLogController(db, cfg);

        // 1) Running job where agent-log.json is created AFTER socket subscribes -> tails live lines until LOG_END
        const runningJob = new Job();
        runningJob.id = 'job-live-1';
        runningJob.status = JobStatus.Running;
        await db.getJobRepository().save(runningJob);

        const liveLines: string[] = [];
        const liveSocket = Object.assign(new EventEmitter(), {
            disconnected: false,
            disconnect() {
                this.disconnected = true;
                this.emit('disconnect', 'server disconnect');
            }
        });
        const liveDone = new Promise<void>((resolve, reject) => {
            liveSocket.on('log:line', (line: string) => liveLines.push(line));
            liveSocket.on('log:line_end', () => resolve());
            liveSocket.on('error', reject);
        });

        const msgPromise = controllerInstance.message(liveSocket as any, { jobId: runningJob.id, sessionId });

        // Simulate JobManager starting planning 150ms later and streaming events incrementally
        await new Promise((r) => setTimeout(r, 150));
        const jobLogDir = join(cfg.jobLogPath(), runningJob.id);
        await mkdir(jobLogDir, { recursive: true });
        const logFile = join(jobLogDir, 'agent-log.json');
        await appendFile(logFile, `${JSON.stringify({ type: 'start', model: 'gpt-6-luna', initialPrompt: 'ctx' })}\n`, 'utf-8');
        await new Promise((r) => setTimeout(r, 120));
        await appendFile(logFile, `${JSON.stringify({ type: 'finish', status: 'succeeded', summary: 'ok' })}\n`, 'utf-8');
        await appendFile(logFile, `${JSON.stringify({ msg: LOG_END_FLAG })}\n`, 'utf-8');

        await msgPromise;
        await liveDone;

        t.is(liveLines.length, 2);
        t.is(JSON.parse(liveLines[0]).type, 'start');
        t.is(JSON.parse(liveLines[1]).type, 'finish');

        // 2) Finished job -> replays all lines via readToEnd and emits log:line_end
        runningJob.status = JobStatus.Finished;
        await db.getJobRepository().save(runningJob);
        const replayLines: string[] = [];
        const replaySocket = Object.assign(new EventEmitter(), {
            disconnected: false,
            disconnect() { this.disconnected = true; }
        });
        const replayDone = new Promise<void>((resolve, reject) => {
            replaySocket.on('log:line', (line: string) => replayLines.push(line));
            replaySocket.on('log:line_end', () => resolve());
            replaySocket.on('error', reject);
        });
        await controllerInstance.message(replaySocket as any, { jobId: runningJob.id, sessionId });
        await replayDone;
        t.true(replayLines.some((l) => JSON.parse(l).type === 'start'));

        // 3) Rejects path-traversal jobId
        let socketErr = '';
        const badSocket = Object.assign(new EventEmitter(), {
            disconnected: false,
            disconnect() { this.disconnected = true; }
        });
        badSocket.on('error', (m: string) => { socketErr = m; });
        await controllerInstance.message(badSocket as any, { jobId: '../secret', sessionId });
        t.is(socketErr, 'invalid job id');
    } finally {
        await rm(tmpProfile, { recursive: true, force: true });
    }
});
