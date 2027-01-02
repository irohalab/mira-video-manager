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

import 'reflect-metadata';
import { RabbitMQService, RemoteFile } from '@irohalab/mira-shared';
import test, { ExecutionContext } from 'ava';
import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'fs/promises';
import { join } from 'path';
import { promisify } from 'util';
import { LlmClient, LlmGenerateStructuredRequest } from '../agent/LlmClient';
import { LlmApiError } from '../agent/LlmApiError';
import { compilePlanToActionMap } from '../agent/PlanGraphCompiler';
import { AudioComparisonClient, audioWindows, OpenAiAudioComparisonClient, validCheck } from '../agent/translation/AudioComparison';
import { alignReference } from '../agent/translation/EpisodeTranslator';
import { Cue, parseScript } from '../agent/translation/TimedText';
import { TranslationContext } from '../agent/translation/TranslationContext';
import { ActionType } from '../domains/ActionType';
import { JobMessage } from '../domains/JobMessage';
import { JobStatus } from '../domains/JobStatus';
import { JobType } from '../domains/JobType';
import { Job } from '../entity/Job';
import { Vertex } from '../entity/Vertex';
import { JobExecutor } from '../JobExecutor';
import { JobManager } from '../JobManager/JobManager';
import { VertexManagerImpl } from '../JobManager/VertexManagerImpl';
import { JobReconciliationService } from '../services/JobReconciliationService';
import { retranslationSource } from '../agent/translation/SubtitlePolicy';
import { AudioExtractor } from './extractors/AudioExtractor';
import { LocalExtractProcessor } from './LocalExtractProcessor';
import { FileManageService } from '../services/FileManageService';
import { S3Service } from '../services/S3Service';
import { FakeConfigManager } from '../test-helpers/FakeConfigManager';
import { FakeDatabaseService } from '../test-helpers/FakeDatabaseService';
import { FakeSentry } from '../test-helpers/FakeSentry';
import { LOG_END_FLAG, translatorLogDirectory, translatorLogPath } from '../utils/Logger';
import { TranslateSubtitleProcessor } from './TranslateSubtitleProcessor';

const reading = {
    sceneStarts: ['c3'],
    notes: [{ cueIds: ['c3'], speaker: 'A', addressee: '', scope: '', detail: 'Later revelation' }],
    recurringTerms: [{ source: 'Alex', cueIds: ['c2', 'c3'] }]
};
const good = { c1: '守夜人！', c2: '亚历，等等！', c3: '亚历，走吧。', c4: '【门声】' };
const cleanReview = { issues: [], suggestions: [] };
const speechEvidence = ['c1', 'c2', 'c3'].map(id => ({ id, status: 'matching_speech' as const }));
const script = [
    '1\n00:00:00,300 --> 00:00:01,000\nThe Watch!',
    '1\n00:00:00,900 --> 00:00:01,800\nAlex, wait!',
    '2\n00:00:03,200 --> 00:00:04,800\nAlex, go!',
    '3\n00:00:04,700 --> 00:00:05,000\n[Door]'
].join('\n\n');

function reply(data: any, lines = good) {
    if (data.stage === 'read') {
        return reading;
    }
    if (data.writable) {
        return { translations: data.writable.map(c => ({ id: c.id, text: lines[c.id], kind: c.kind })) };
    }
    return cleanReview;
}

function scripted(handler: (data: any, req: LlmGenerateStructuredRequest) => any): LlmClient {
    return {
        chatWithTools: async () => { throw new Error('No tools allowed'); },
        generateStructured: async <T>(req: LlmGenerateStructuredRequest) => {
            req.onUsage?.({ promptTokens: 2, completionTokens: 1, totalTokens: 3 });
            return await handler(JSON.parse(req.prompt), req) as T;
        }
    };
}

function listenerClient() {
    const config = new FakeConfigManager();
    config.llmConfig = () => ({
        ...new FakeConfigManager().llmConfig(), listenerModel: 'listener',
        listenerApiBaseUrl: 'https://listener.example/v1', listenerApiKey: 'listener-secret'
    });
    return new OpenAiAudioComparisonClient(config);
}

async function fixture(t: ExecutionContext, listener?: AudioComparisonClient) {
    const dir = join(process.cwd(), '.subtitle-test-' + randomUUID());
    t.teardown(() => rm(dir, { force: true, recursive: true }));
    const db = new FakeDatabaseService();
    const config = new FakeConfigManager();
    config.profilePath = dir;
    config.llmConfig = () => ({ ...new FakeConfigManager().llmConfig(), listenerModel: listener && 'audio-model' });
    config.getFileUrl = (file, id) => `http://executor/video/output/${id}/${file}`;
    const s3 = new S3Service(config);
    const sentry = new FakeSentry();
    const files = new FileManageService(config, s3, sentry);
    const job = Object.assign(new JobMessage(), {
        id: randomUUID(), jobId: randomUUID(), useAgent: true, jobType: JobType.NORMAL_JOB,
        videoId: 'video', bangumiId: 'series', fileMapping: { episodeNo: '4' }, videoFile: new RemoteFile(),
        agentConfig: { allowAiTranslation: true, translationPrompt: 'test note', subtitleRequired: true }
    });
    await mkdir(files.getLocalPath('', job.id), { recursive: true });
    const plan = compilePlanToActionMap([{ id: 'finish', type: 'validate' }], {
        config: job.agentConfig, durationMs: 5000, model: config.llmConfig().translationModel,
        source: { fileIndex: 0, format: 'srt', language: 'en' }, listenerConfigured: !!listener,
        audio: listener && { index: 2, language: 'ja', offsetMs: 250, dub: false }
    });
    job.actions = plan.actionMap;
    const vertex = (id: string) => Object.assign(new Vertex(), {
        jobId: job.jobId, action: plan.actionMap[id], actionType: plan.actionMap[id].type
    });
    const source = vertex('translation_subtitle');
    source.outputPath = files.getLocalPath(`${source.id}.srt`, job.id);
    await writeFile(source.outputPath, script);
    const parents = [source];
    if (listener) {
        const audio = vertex('translation_audio');
        audio.outputPath = files.getLocalPath(`${audio.id}.mka`, job.id);
        await promisify(execFile)('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=5', '-c:a', 'flac', audio.outputPath]);
        parents.unshift(audio);
    }
    await db.getVertexRepository().save(parents);
    const key = { bangumiId: job.bangumiId, language: 'zh-Hans' };
    const guide = db.getTranslationGuideRepository();
    await guide.edit(key, {
        revision: 0, prompt: 'style', approvedTerms: [{ source: 'Watch', target: '守夜人' }], decisions: []
    });
    await guide.publish(key, 2, [{ source: 'Alex', target: '亚历', cueIds: ['c2'] }]);
    await guide.publish(key, 10, [{ source: 'Alex', target: 'Future', cueIds: ['c2'] }]);
    const logs: string[] = [];
    const prepare = async (client: LlmClient) => {
        const context = new TranslationContext(config);
        context.load = async () => ({
            episodeNo: 4, episodeSummary: 'Late twist', episodeTitles: ['Episode four'],
            series: { titles: ['The Watch'], summary: 'A city at night', characters: [], fetchedAt: 1 }
        });
        const processor = new TranslateSubtitleProcessor(config, db, client, listener, context, files);
        processor.registerLogHandler(log => logs.push(log));
        const action = vertex('translate');
        action.upstreamVertexIds = parents.map(v => v.id);
        await processor.prepare(job, action);
        return { processor, action };
    };
    const finish = async (translation: Vertex, success = true) => {
        const video = vertex('finish');
        video.outputPath = files.getLocalPath(`${video.id}.mp4`, job.id);
        const completed = Object.assign(new Job(), {
            jobMessage: job, id: job.jobId, jobMessageId: job.id,
            status: JobStatus.Finished, actionMap: plan.actionMap, metadata: { thumbnailPath: 'thumb.png', keyframeImagePathList: [] }
        });
        let result;
        const mq: any = { publish: async (_exchange, _key, message) => { result = message; return success; } };
        const executor = new JobExecutor(config, sentry, mq, files, s3, db, null);
        await (executor as any).notifyFinished(completed, [source, translation, video]);
        return result;
    };
    return { prepare, logs, guide, key, finish, job, source, dir };
}

test('retranslation downloads only saved inputs, listens, finishes without video metadata, and replays only the new subtitle', async t => {
    const db = new FakeDatabaseService();
    const config = new FakeConfigManager();
    config.profilePath = join(process.cwd(), '.subtitle-test-' + randomUUID());
    t.teardown(() => rm(config.profilePath, { recursive: true, force: true }));
    config.storageType = () => 'S3';
    config.s3Config = () => ({ region: 'us-east-1' });
    config.s3publicConfig = () => ({ videoBucket: 'videos', imageBucket: 'images' });
    config.subtitleArchiveBucket = () => 'private';
    const job = new Job();
    job.status = JobStatus.Queueing;
    job.jobMessageId = randomUUID();
    job.jobMessage = Object.assign(new JobMessage(), {
        id: job.jobMessageId, jobId: job.id, videoId: 'video', bangumiId: 'series',
        operation: 'retranslate' as const, targetSubtitleLanguage: 'zh-Hans',
        jobType: JobType.NORMAL_JOB, useAgent: true, agentConfig: { allowAiTranslation: true },
        videoFile: { filename: 'saved.mp4', fileUri: 's3://videos/saved.mp4' },
        otherFiles: [{ filename: 'source.srt', fileUri: 's3://private/original.srt',
            artifactMeta: { kind: 'subtitle', origin: 'source', clientPlayable: false, language: 'en', format: 'srt' } }]
    });
    t.throws(() => retranslationSource(job.jobMessage, config), {message: /listener/});
    config.llmConfig = () => ({ ...new FakeConfigManager().llmConfig(), listenerModel: 'listener' });
    t.throws(() => retranslationSource({...job.jobMessage, otherFiles: []}, config), {message: /archived/});
    const sentry = new FakeSentry();
    const s3 = new S3Service(config);
    const files = new FileManageService(config, s3, sentry);
    const downloads: string[] = [];
    s3.download = async (uri, dest) => {
        downloads.push(uri);
        if (uri.endsWith('.srt')) {
            return writeFile(dest, script);
        }
        await promisify(execFile)('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=32x32:d=5',
            '-f', 'lavfi', '-i', 'sine=duration=5', '-c:v', 'mpeg4', '-c:a', 'aac', dest]);
    };
    let listened = 0;
    const listener: AudioComparisonClient = {
        compare: async ({windowId, cues}) => {
            listened++;
            return {windowId, checkedIds: cues.map(c => c.id), observations: [], speechEvidence};
        }
    };
    const vm = new VertexManagerImpl(type => {
        if (type === ActionType.Extract) {
            return new LocalExtractProcessor(config, (vertex, log) => new AudioExtractor(vertex, log), sentry, files);
        }
        t.is(type, ActionType.TranslateSubtitle);
        return new TranslateSubtitleProcessor(config, db, scripted(data => reply(data)), listener,
            new TranslationContext(config), files);
    }, db, config, sentry, files);
    const jm = new JobManager(db, config, () => vm, files, null, sentry);
    t.teardown(() => jm.dispose());
    await db.getJobRepository().save(job);
    const done = new Promise<void>((resolve, reject) => {
        jm.events.once(JobManager.EVENT_JOB_FINISHED, () => resolve());
        jm.events.once(JobManager.EVENT_JOB_FAILED, () => reject(new Error('Retranslation failed')));
    });
    await jm.start(job.id, 'executor', false);
    await done;
    await vm.stop();
    t.deepEqual(downloads, ['s3://videos/saved.mp4', 's3://private/original.srt']);
    t.is(listened, 1);
    t.is((await db.getJobRepository().findOne({id: job.id})).status, JobStatus.Finished);
    t.falsy(job.metadata);
    t.deepEqual(Object.keys(job.actionMap), ['audio', 'translate']);
    const outputs = await db.getVertexRepository().getOutputVertices(job.id);
    t.is(outputs.length, 1);
    t.is(outputs[0].actionType, ActionType.TranslateSubtitle);
    const uploads: string[] = [];
    s3.upload = async (path, kind, prefix) => {
        t.is(kind, 'subtitle');
        t.true((await readFile(path, 'utf8')).includes(good.c1));
        uploads.push(path);
        return `s3://videos/${prefix}.vtt`;
    };
    s3.objectExists = async (bucket, key) => bucket === 'videos' && key === `${outputs[0].id}.vtt`;
    const messages: {subtitle: RemoteFile}[] = [];
    const mq: RabbitMQService = {
        initConsumer: async () => undefined, initPublisher: async () => undefined, consume: async queue => queue,
        publish: async (exchange, key, message) => {
            t.is(exchange, 'video_manager');
            t.is(key, 'subtitle_complete');
            t.notRegex(JSON.stringify(message), /private|metadata|processedFiles|\.mp4/);
            messages.push(message);
            return true;
        }
    };
    const executor = new JobExecutor(config, sentry, mq, files, s3, db, null);
    // tslint:disable-next-line:no-string-literal
    await executor['notifyFinished'](job, outputs);
    db.getJobRepository().getReconcilableFinishedJobs = async () => [job];
    const reconciler = new JobReconciliationService(db, mq, config, sentry, s3);
    t.is((await reconciler.reconcileFinishedJobs(['video'])).reconciled, 0);
    t.is((await reconciler.reconcileFinishedJobs(['video'], 'retranslate')).reconciled, 1);
    t.deepEqual(uploads, [outputs[0].outputPath]);
    t.is(messages.length, 2);
    t.deepEqual(messages[1].subtitle, messages[0].subtitle);
    t.is(messages[0].subtitle.fileUri, `s3://videos/${outputs[0].id}.vtt`);
});

test('Read, draft by scene, review and repair pinned lines, then deliver three typed outputs before publishing memory', async t => {
    const { prepare, logs, guide, key, finish } = await fixture(t);
    const stages: string[] = [];
    const { processor, action } = await prepare(scripted((data, req) => {
        stages.push(data.stage);
        t.is(req.model, 'test-translation-model');
        t.regex(req.systemPrompt, /\p{Script=Han}/u);
        t.true(req.systemPrompt.includes('targetLanguage'));
        t.is(data.targetLanguage, 'zh-Hans');
        t.false(req.prompt.includes('Future'));
        t.is(data.ruleNote, 'test note');
        if (data.stage !== 'read') {
            t.regex(req.systemPrompt, /中文译文.*默认单行/);
            t.notRegex(req.prompt, /中文译文.*默认单行/);
        }
        t.is(data.context.series.summary, 'A city at night');
        t.is(data.context.episodeSummary, data.stage === 'read' ? 'Late twist' : undefined);
        if (data.stage === 'draft') {
            if (data.writable[0].id === 'c1') {
                t.deepEqual(data.notes, []);
                t.is(data.earlierSuggestions[0].episodeNo, 2);
            } else {
                t.is(data.neighbours[1].translation, good.c2);
                t.is(data.notes[0].detail, 'Later revelation');
            }
            return reply(data, { ...good, c1: '错！' });
        }
        if (data.stage === 'review') {
            t.is(data.pairs.length, 4);
            t.is(data.recurring[0].uses.length, 2);
            return {
                issues: [{ id: 'c3', reason: 'register', correction: '走吧' }],
                suggestions: [
                    { source: 'Door', target: '门声', scope: '', cueIds: ['c4'] },
                    { source: 'Door', target: '门声', scope: '', cueIds: ['c999'] },
                    { source: 'Unknown', target: '门声', scope: '', cueIds: ['c4'] },
                    { source: 'Door', target: '<private>', scope: '', cueIds: ['c4'] }
                ]
            };
        }
        if (data.stage === 'repair') {
            t.is(data.writable.length, 1);
            t.true(['c1', 'c3'].includes(data.writable[0].id));
            if (data.writable[0].id === 'c1') {
                t.regex(data.issues[0].reason, /\p{Script=Han}/u);
                t.is(data.issues[0].correction, '守夜人');
            }
        }
        return reply(data);
    }));
    const path = await processor.process(action);
    t.deepEqual(stages, ['read', 'draft', 'draft', 'review', 'repair', 'repair', 'recheck']);
    t.deepEqual(parseScript(await readFile(path, 'utf8'), 'vtt', 5000).map(c => c.text), Object.values(good));
    t.true(logs.includes(JSON.stringify({ totalUsage: { promptTokens: 14, completionTokens: 7, totalTokens: 21 } })));
    t.regex(logs.join(' '), /Ignored 3 invalid term suggestions/);
    t.notRegex(logs.join(' '), /Watch|亚历|style|test note|Later revelation|Unknown|<private>/);
    await finish(action, false);
    t.is((await guide.get(key)).suggestions.length, 2);
    const result = await finish(action);
    t.deepEqual(result.processedFiles.map(f => [f.artifactMeta.kind, f.artifactMeta.clientPlayable]), [
        ['subtitle', false], ['subtitle', true], ['video', true]
    ]);
    t.true(result.processedFiles.every(f => f.fileUri.endsWith(f.filename)));
    await finish(action);
    const updated = await guide.get(key);
    t.is(updated.suggestions.length, 3);
    t.is(updated.approvedTerms.length, 1);
    t.is(updated.suggestions.find(s => s.source === 'Door').episodeNo, 4);
});

test('Text-only review limits corrections to the current pairs and retries only the rejected section', async t => {
    const { prepare, source, logs } = await fixture(t);
    const lines = Array.from({ length: 101 }, (_, i) =>
        `${i + 1}\n00:00:00,${String(i * 9).padStart(3, '0')} --> 00:00:01,000\nAlex, wait!`);
    await writeFile(source.outputPath, lines.join('\n\n'));
    const reviews: string[] = [];
    const { processor, action } = await prepare(scripted((data, req) => {
        if (data.writable) {
            return { translations: data.writable.map(c => ({ id: c.id, text: '亚历，等等！', kind: 'sign' })) };
        }
        if (data.stage !== 'review') {
            return reply(data);
        }
        const ids = data.pairs.map(pair => pair.id);
        reviews.push(ids[0]);
        t.false('listeningTrack' in data);
        t.true(data.pairs.every(pair => !('audio' in pair)));
        t.is(data.recurring[0].uses.length, 101);
        t.like(req.jsonSchema, { properties: {
            issues: { items: { properties: { id: { enum: ids } } } },
            suggestions: { items: { properties: { cueIds: { items: { enum: ids } } } } }
        } });
        if (reviews.length === 1) {
            return { issues: [{ id: 'c101', reason: 'private reason', correction: 'private correction' }], suggestions: [] };
        }
        if (reviews.length === 2) {
            t.regex(req.systemPrompt, /上次.*pairs/);
            t.notRegex(req.systemPrompt, /private reason|private correction/);
        }
        return cleanReview;
    }));
    const path = await processor.process(action);
    t.deepEqual(reviews, ['c1', 'c1', 'c101']);
    const rendered = await readFile(path, 'utf8');
    t.is(parseScript(rendered, 'vtt', 5000).length, 101);
    t.notRegex(rendered, /line:/);
    t.regex(logs.join(' '), /review \(c1-c100\).*outside/);
    t.notRegex(logs.join(' '), /private reason|private correction/);
});

test('Only corroborated scoreboard text moves above overlapping speech, including after repair and resume', async t => {
    let calls = 0;
    const listener: AudioComparisonClient = {
        compare: async ({ windowId, cues }) => {
            calls++;
            return {
                windowId, checkedIds: cues.map(c => c.id), observations: [],
                speechEvidence: [
                    { id: 'c2', status: 'matching_speech' },
                    { id: 'c1', status: 'no_matching_speech' },
                    { id: 'c3', status: 'uncertain' }
                ]
            };
        }
    };
    const { prepare, source } = await fixture(t, listener);
    await writeFile(source.outputPath, script.replace('01,000\nThe Watch!', '02,500\nHOME\nVISITORS'));
    const lines = { ...good, c1: '主队\n客队' };
    const client = scripted(data => {
        if (data.stage === 'draft') {
            if (data.writable[0].id === 'c1') {
                t.deepEqual(data.writable.map(c => c.speechEvidence), ['no_matching_speech', 'matching_speech']);
            }
            return { translations: data.writable.map(c => ({ id: c.id, text: lines[c.id], kind: 'sign' })) };
        }
        if (data.stage === 'review') {
            t.deepEqual(data.pairs.map(c => c.kind), ['sign', 'dialogue', 'dialogue', 'accessibility']);
            return { issues: [{ id: 'c1', reason: 'wording', correction: lines.c1 }], suggestions: [] };
        }
        if (data.stage === 'repair') {
            t.is(data.writable[0].kind, 'sign');
            return { translations: [{ id: 'c1', text: lines.c1, kind: 'dialogue' }] };
        }
        if (data.stage === 'recheck') {
            return { issues: [{ id: 'c1', reason: 'wording', correction: '主场\n客场' }], suggestions: [] };
        }
        return reply(data);
    });
    const first = await prepare(client);
    const output = await readFile(await first.processor.process(first.action), 'utf8');
    t.true(output.includes('00:00:00.300 --> 00:00:02.500 line:5%\n主场\n客场'));
    t.is(output.match(/line:/g).length, 1);
    const resumed = await prepare(scripted(() => t.fail('Unexpected request on resume')));
    t.is(await readFile(await resumed.processor.process(resumed.action), 'utf8'), output);
    t.is(calls, 1);
});

test('Final recheck applies validated corrections to repaired cues and neighbors without another model pass', async t => {
    const { prepare, logs, dir, job } = await fixture(t);
    const stages: string[] = [];
    const client = scripted((data, request) => {
        stages.push(data.stage);
        if (data.stage === 'review') {
            return { issues: [{ id: 'c2', reason: 'address', correction: '亚历，等一下！' }], suggestions: [] };
        }
        if (data.stage === 'recheck') {
            t.regex(request.systemPrompt, /最终复核/);
            t.deepEqual(data.pairs.map(pair => pair.id), ['c1', 'c2', 'c3']);
            return { issues: [
                { id: 'c2', reason: 'address', correction: '亚历，请等一下！' },
                { id: 'c3', reason: 'continuity', correction: '亚历，我们走吧。' }
            ], suggestions: [] };
        }
        return reply(data);
    });
    const { processor, action } = await prepare(client);
    const expected = [good.c1, '亚历，请等一下！', '亚历，我们走吧。', good.c4];
    const read = async (path: string) => parseScript(await readFile(path, 'utf8'), 'vtt', 5000).map(c => c.text);
    t.deepEqual(await read(await processor.process(action)), expected);
    const resumed = await prepare(client);
    t.deepEqual(await read(await resumed.processor.process(resumed.action)), expected);
    t.deepEqual(stages, ['read', 'draft', 'draft', 'review', 'repair', 'recheck']);
    t.notRegex(logs.join(' '), /continuity|我们走吧/);
    const transcript = translatorLogPath(join(dir, 'log'), job.jobId, action.id);
    const raw = await readFile(transcript, 'utf8');
    t.is((await stat(transcript)).mode.toString(8).slice(-3), '600');
    t.notRegex(raw, /The Watch!|test note|A city at night|Late twist|seriesStyle|ruleNote|systemPrompt|input_audio/);
    const entries = raw.trim().split('\n').map(line => JSON.parse(line));
    t.deepEqual(entries.pop(), { msg: LOG_END_FLAG });
    t.deepEqual(entries.map(entry => entry.stage), stages);
    t.like(entries.at(-1), { stage: 'recheck', range: 'c1-c3', attempt: 1, model: 'test-translation-model' });
    t.deepEqual(entries.at(-1).response.issues[1], { id: 'c3', reason: 'continuity', correction: expected[2] });
    const replay = await readFile(translatorLogPath(join(dir, 'log'), job.jobId, resumed.action.id), 'utf8');
    t.deepEqual(JSON.parse(replay), { msg: LOG_END_FLAG });
});

test('A final correction cannot inject markup or remove an approved term', async t => {
    for (const correction of ['<b>守夜人</b>', '未核准']) {
        const { prepare } = await fixture(t);
        const { processor, action } = await prepare(scripted(data => {
            if (data.stage === 'review' || data.stage === 'recheck') {
                return { issues: [{ id: 'c1', reason: 'wording', correction }], suggestions: [] };
            }
            return reply(data);
        }));
        await t.throwsAsync(() => processor.process(action), { message: /Invalid subtitle response|Unresolved approved term/ });
        await t.throwsAsync(() => stat(action.outputPath), { code: 'ENOENT' });
    }
});

test('Unavailable chat storage reports a warning without losing the translation', async t => {
    const { prepare, logs, dir, job } = await fixture(t);
    const root = join(dir, 'log');
    await mkdir(join(root, job.jobId), { recursive: true });
    await writeFile(translatorLogDirectory(root, job.jobId), 'not a directory');
    const { processor, action } = await prepare(scripted(data => reply(data)));
    const output = await processor.process(action);
    t.deepEqual(parseScript(await readFile(output, 'utf8'), 'vtt', 5000).map(c => c.text), Object.values(good));
    t.regex(logs.join(' '), /Could not write translator chat log/);
    t.notRegex(logs.join(' '), /test note|守夜人/);
});

test('Invalid review issues still fail closed with a safe reason after one retry', async t => {
    const { prepare, logs } = await fixture(t);
    let reviews = 0;
    const { processor, action } = await prepare(scripted(data => {
        if (data.stage !== 'review') {
            return reply(data);
        }
        const issue = { id: 'c2', reason: 'sensitive reason', correction: 'sensitive correction' };
        const issues = ++reviews === 1 ? [issue, issue] : [{ ...issue, correction: ' ' }];
        return { issues, suggestions: [] };
    }));
    const error = await t.throwsAsync(() => processor.process(action), { message: /review failed \(c1-c4\).*empty.*correction/ });
    t.is(reviews, 2);
    t.regex(logs.join(' '), /duplicate issue/);
    t.notRegex(logs.join(' ') + error.message, /sensitive/);
    await t.throwsAsync(() => stat(action.outputPath), { code: 'ENOENT' });
});

test('Listener failures identify the actual route, model and each attempt without exposing private data', async t => {
    const config = new FakeConfigManager();
    config.llmConfig = () => ({
        ...new FakeConfigManager().llmConfig(),
        listenerModel: 'Qwen3-Omni-30B-A3B-Instruct',
        listenerApiBaseUrl: 'https://listener.example/?token=private-query#private-fragment'
    });
    const listener = new OpenAiAudioComparisonClient(config);
    let attempts = 0;
    listener.fetchFn = async (url, init) => {
        t.is(new URL(String(url)).pathname, '/chat/completions');
        t.false(new Headers(init.headers).has('Authorization'));
        if (++attempts === 1) {
            throw new TypeError('private network message', { cause: { code: 'ENOTFOUND', message: 'private cause' } });
        }
        if (attempts === 2) {
            return Response.json({ detail: 'Not Found' }, { status: 404 });
        }
        return Response.json({ error: {
            type: 'NotFoundError', code: 'model_not_found', message: 'private provider message: Alex, wait!'
        } }, { status: 404 });
    };
    const { prepare, logs } = await fixture(t, listener);
    const { processor, action } = await prepare(scripted(data => reply(data)));
    const error = await t.throwsAsync(() => processor.process(action));
    const failures = logs.filter(line => line.startsWith('Listener w1'));
    t.is(attempts, 3);
    t.is(failures.length, 3);
    t.regex(failures[0], /attempt 1\/3.*ENOTFOUND/);
    t.regex(failures[1], /attempt 2\/3.*HTTP 404.*\/v1/);
    t.regex(failures[2], /attempt 3\/3.*HTTP 404.*model_not_found/);
    for (const line of failures) {
        t.true(line.includes('POST https://listener.example/chat/completions'));
        t.true(line.includes('model=Qwen3-Omni-30B-A3B-Instruct'));
        t.true(line.includes('auth=none'));
        t.regex(line, /requestBytes=\d+/);
    }
    t.regex(error.message, /Listener failed w1 \(c1,c2,c3\).*HTTP 404.*model_not_found/);
    t.notRegex(logs.join(' ') + error.stack, /private|Alex|The Watch|test note|test-key|input_audio|UklGR/);
});

test('Listener retries malformed replies and incomplete coverage inside Markdown fences', async t => {
    const listener = listenerClient();
    let calls = 0;
    listener.fetchFn = async () => {
        const content = ++calls === 1 ? 'invalid private response' : '```\n' + JSON.stringify({
            windowId: 'w1', checkedIds: calls === 2 ? ['c1', 'c2'] : ['c1', 'c2', 'c3'], speechEvidence, observations: []
        }) + '\n```';
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
    };
    const { prepare, logs } = await fixture(t, listener);
    const { processor, action } = await prepare(scripted(data => {
        if (data.stage === 'review') {
            t.true(data.pairs.every(pair => !('audio' in pair)));
        }
        return reply(data);
    }));
    await processor.process(action);
    const attempts = logs.filter(line => line.startsWith('Listener w1'));
    t.is(attempts.length, 3);
    t.regex(attempts[0], /\/v1\/chat\/completions.*auth=configured.*HTTP 200.*invalid JSON.*content/);
    t.regex(attempts[1], /HTTP 200.*checkedIds.*expected 3.*received 2/);
    t.regex(attempts[2], /attempt 3\/3 succeeded.*notes=0/);
    t.notRegex(logs.join(' '), /listener-secret|invalid private response|Alex|input_audio/);
});

test('Listener rejects duplicate and unknown speech evidence even with complete checked IDs', async t => {
    const listener = listenerClient();
    let calls = 0;
    listener.fetchFn = async () => {
        const evidence = [...speechEvidence];
        if (++calls === 1) {
            evidence[0] = evidence[1];
        } else if (calls === 2) {
            evidence[0] = { ...evidence[0], id: 'c99' };
        }
        const content = JSON.stringify({
            windowId: 'w1', checkedIds: ['c1', 'c2', 'c3'], observations: [], speechEvidence: evidence
        });
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
    };
    const { prepare, logs } = await fixture(t, listener);
    const { processor, action } = await prepare(scripted(data => reply(data)));
    await processor.process(action);
    t.is(calls, 3);
    t.is(logs.filter(line => line.includes('invalid or duplicate speechEvidence')).length, 2);
});

test('Fenced listener JSON works on the first attempt and private chat retains the original Markdown', async t => {
    const listener = listenerClient();
    const note = { id: 'c2', kind: 'tone', detail: 'Hesitant delivery' };
    const check = { windowId: 'w1', checkedIds: ['c1', 'c2', 'c3'], speechEvidence, observations: [note] };
    const content = '  ```json\n' + JSON.stringify(check, null, 2) + '\n```  ';
    let calls = 0;
    listener.fetchFn = async () => {
        calls++;
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
    };
    const { prepare, logs, dir, job } = await fixture(t, listener);
    const { processor, action } = await prepare(scripted(data => {
        if (data.stage === 'review') {
            t.deepEqual(data.pairs[1].audio, note);
        }
        return reply(data);
    }));
    await processor.process(action);
    t.is(calls, 1);
    const chat = await readFile(translatorLogPath(join(dir, 'log'), job.jobId, action.id), 'utf8');
    const entry = chat.trim().split('\n').map(line => JSON.parse(line)).find(turn => turn.stage === 'listen');
    t.like(entry, { attempt: 1, response: { windowId: 'w1', content } });
    t.notRegex(logs.join(' '), /Hesitant delivery|```/);
});

test('Private listener chat preserves each unparseable answer exactly without exposing it in progress or errors', async t => {
    const listener = listenerClient();
    const contents = ['  ```json\n{"private":\n```  ', 'private explanation\n{}', '{"private":"unfinished'];
    let calls = 0;
    listener.fetchFn = async () => Response.json({
        choices: [{ finish_reason: 'stop', message: { content: contents[calls++], reasoning_content: 'not-for-chat' } }]
    });
    const { prepare, logs, dir, job } = await fixture(t, listener);
    const { processor, action } = await prepare(scripted(data => reply(data)));
    const error = await t.throwsAsync(() => processor.process(action), { message: /after 3 attempts.*invalid JSON/ });
    t.notRegex(logs.join(' ') + error.stack, /private|not-for-chat|listener-secret/);
    const raw = await readFile(translatorLogPath(join(dir, 'log'), job.jobId, action.id), 'utf8');
    t.notRegex(raw, /not-for-chat|listener-secret|input_audio|test note|Alex, wait/);
    const entries = raw.trim().split('\n').map(line => JSON.parse(line));
    t.deepEqual(entries.pop(), { msg: LOG_END_FLAG });
    const replies = entries.filter(entry => entry.stage === 'listen');
    t.is(replies.length, contents.length);
    for (const [index, content] of contents.entries()) {
        t.like(replies[index], {
            model: 'listener', range: 'c1-c3', attempt: index + 1, response: { windowId: 'w1', content }
        });
    }
});

test('Legacy listener verdicts cannot veto a window or displace useful notes and timed text', async t => {
    const listener = listenerClient();
    const note = { id: 'c2', kind: 'address', detail: '说话人用敬称。' };
    let calls = 0;
    listener.fetchFn = async (_url, init) => {
        const body = JSON.parse(init.body as string);
        t.notRegex(body.messages[0].content, /mismatch/);
        const content = ++calls < 3 ? '{' : JSON.stringify({
            windowId: 'w1', checkedIds: ['c1', 'c2', 'c3'], speechEvidence,
            observations: [
                { id: 'c1', kind: 'mismatch', detail: 'private verdict' },
                note,
                { id: 'c3', kind: 'mismatch', detail: 'private verdict' }
            ]
        });
        return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
    };
    const { prepare, logs } = await fixture(t, listener);
    const source = parseScript(script, 'srt', 5000);
    const client = scripted((data, req) => {
        t.notRegex(req.prompt, /private verdict/);
        for (const cue of data.writable || data.pairs || []) {
            t.is(cue.text, source.find(c => c.id === cue.id).text);
            t.deepEqual(cue.audio, cue.id === note.id ? note : undefined);
        }
        return reply(data);
    });
    const { processor, action } = await prepare(client);
    const output = await processor.process(action);
    t.deepEqual(parseScript(await readFile(output, 'utf8'), 'vtt', 5000), source.map(c => ({ ...c, text: good[c.id] })));
    const resumed = await prepare(client);
    await resumed.processor.process(resumed.action);
    t.is(calls, 3);
    t.regex(logs.join(' '), /attempt 3\/3 succeeded.*notes=1.*2 legacy verdicts ignored/);
    t.notRegex(logs.join(' '), /private verdict|敬称|Alex/);
});

test('Listener logs a timeout but does not retry or report cancellation as another failure', async t => {
    let calls = 0;
    const listener: AudioComparisonClient = {
        compare: async () => {
            if (++calls === 1) {
                throw new DOMException('private request details', 'TimeoutError');
            }
            await processor.cancel();
            throw new Error('late provider response');
        }
    };
    const { prepare, logs } = await fixture(t, listener);
    const { processor, action } = await prepare(scripted(data => reply(data)));
    await t.throwsAsync(() => processor.process(action), { name: 'AbortError' });
    t.is(calls, 2);
    t.regex(logs.join(' '), /attempt 1\/3.*timed out/);
    t.notRegex(logs.join(' '), /attempt 2\/3|private request details|late provider response/);
});

test('Cancel discards late draft, resume reuses checked audio and earlier scene across new vertex IDs, edits invalidate it', async t => {
    let heard = 0;
    const listener: AudioComparisonClient = {
        compare: async input => {
            heard++;
            t.is(input.audio.toString('ascii', 0, 4), 'RIFF');
            t.is(input.cues[0].startMs, 50);
            t.deepEqual(input.cues.map(c => c.id), ['c1', 'c2', 'c3']);
            return { windowId: input.windowId, checkedIds: heard === 1 ? [] : ['c1', 'c2', 'c3'],
                speechEvidence,
                observations: [{ id: 'c1', kind: 'unclear', detail: 'Overlap' }] };
        }
    };
    const { prepare, guide, key } = await fixture(t, listener);
    let scene = 0;
    const first = await prepare(scripted(async (data, req) => {
        if (data.stage === 'draft') {
            scene++;
            if (scene === 1) {
                t.is(data.writable[0].audio.kind, 'unclear');
            } else {
                await first.processor.cancel();
                t.true(req.signal.aborted);
            }
        }
        return reply(data);
    }));
    await t.throwsAsync(() => first.processor.process(first.action), { name: 'AbortError' });
    await t.throwsAsync(() => stat(first.action.outputPath), { code: 'ENOENT' });
    const after: string[] = [];
    const client = scripted(data => {
        after.push(data.stage);
        return reply(data);
    });
    const resumed = await prepare(client);
    t.not(first.action.id, resumed.action.id);
    await resumed.processor.process(resumed.action);
    t.deepEqual(after, ['draft', 'review']);
    t.is(heard, 2);
    await guide.edit(key, { ...await guide.get(key), prompt: 'new style', decisions: [] });
    const changed = await prepare(client);
    await changed.processor.process(changed.action);
    t.deepEqual(after.slice(2), ['read', 'draft', 'draft', 'review']);
    t.is(heard, 3);
});

test('Corrupt responses, persistent pin violations and missing listener coverage fail closed', async t => {
    for (const corruption of ['foreign', 'markup', 'kind', 'pin', 'provider', 'listener']) {
        const listener: AudioComparisonClient = { compare: async req => ({
            windowId: req.windowId, checkedIds: ['c1', 'c1', 'c3'], speechEvidence, observations: []
        }) };
        const { prepare, logs } = await fixture(t, corruption === 'listener' ? listener : undefined);
        const { processor, action } = await prepare(scripted(data => {
            if (data.writable) {
                if (corruption === 'provider') {
                    throw new Error('sensitive provider payload');
                }
                const result = reply(data) as any;
                if (corruption === 'foreign') {
                    result.translations[0].id = 'c9';
                } else if (corruption === 'kind') {
                    result.translations[0].kind = 'line:0';
                } else {
                    result.translations[0].text = corruption === 'markup' ? '<b>bad</b>' : '未绑定';
                }
                return result;
            }
            return reply(data);
        }));
        const error = await t.throwsAsync(() => processor.process(action));
        t.regex(error.message, /draft failed|approved term|Listener failed w1/);
        t.notRegex(logs.join(' ') + error.message, /sensitive provider payload/);
        await t.throwsAsync(() => stat(action.outputPath), { code: 'ENOENT' });
    }
});

test('A non-retryable model failure crosses the worker boundary without exposing the provider response', async t => {
    const { prepare, logs, dir, job } = await fixture(t);
    let requests = 0;
    const { processor, action } = await prepare(scripted(() => {
        requests++;
        throw new LlmApiError('private error', 401, false, 'private response');
    }));
    const error = await t.throwsAsync(() => processor.process(action), { message: /read failed .*HTTP 401/ });
    t.is(requests, 1);
    t.notRegex(logs.join(' ') + error.message, /private/);
    const chat = await readFile(translatorLogPath(join(dir, 'log'), job.jobId, action.id), 'utf8');
    t.deepEqual(JSON.parse(chat), { msg: LOG_END_FLAG });
    await t.throwsAsync(() => stat(action.outputPath), { code: 'ENOENT' });
});

test('Dialogue windows are bounded, exclude signs and skip gaps; reference alignment depends on intervals not indices', t => {
    const dialogue: Cue[] = Array.from({ length: 21 }, (_, i) => ({
        id: `c${i}`, startMs: i * 10000, endMs: i * 10000 + 3000, text: 'Hello!', kind: 'dialogue'
    }));
    const cues: Cue[] = [...dialogue, { ...dialogue[0], id: 'sign', kind: 'sign' },
        { ...dialogue[1], id: 'last', startMs: 300000, endMs: 303000 }];
    const windows = audioWindows(cues, { language: 'ja', dub: false, index: 1, offsetMs: 0 }, 305000);
    t.is(windows.length, 3);
    t.true(windows.every(w => w.endMs - w.startMs <= 120000));
    t.deepEqual(windows.flatMap(w => w.cues.map(c => c.id)), [...dialogue.map(c => c.id), 'last']);
    t.false(validCheck({ windowId: 'w3', checkedIds: ['last'], speechEvidence: [{ id: 'last', status: 'uncertain' }],
        observations: [{ id: 'sign', kind: 'tone', detail: 'a' }] }, windows.at(-1)));
    const reference = [{ ...dialogue[2], text: 'unrelated' }, { ...dialogue[0], text: 'first', endMs: 1000 },
        { ...dialogue[0], text: 'second', startMs: 1100 }];
    t.deepEqual(alignReference(dialogue.slice(0, 2), reference).get('c0'), ['first', 'second']);
});

test('Reference alignment handles nested, unordered and ambiguous cues without reordering the script', t => {
    const cue = (id: string, startMs: number, endMs: number, kind: Cue['kind'] = 'dialogue'): Cue =>
        ({ id, text: id, startMs, endMs, kind });
    const source = [cue('late', 8000, 9000), cue('long', 0, 10000), cue('early', 2000, 3000)];
    const reference = [
        cue('second half', 8500, 9000), cue('first half', 8000, 8500), cue('sign', 8000, 9000, 'sign'),
        cue('55 percent', 1550, 2550), cue('54 percent', 1540, 2540), cue('ended', 1000, 2000)
    ];
    t.deepEqual([...alignReference(source, reference)], [
        ['late', ['second half', 'first half']],
        ['early', ['55 percent']]
    ]);
    const sparse = source.concat(cue('extra', 10000, 11000));
    t.is(alignReference(sparse, [cue('only early', 2200, 2800, 'sign')]).size, 0);
    t.is(alignReference(sparse, [cue('only extra', 10000, 11000)]).size, 0);
});
