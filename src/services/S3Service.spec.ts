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

import test from 'ava';
import 'reflect-metadata';
import { RabbitMQService } from '@irohalab/mira-shared';
import { S3Service } from './S3Service';
import { FakeConfigManager } from '../test-helpers/FakeConfigManager';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { CreateBucketCommand, HeadBucketCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { JobReconciliationService } from './JobReconciliationService';
import { FakeDatabaseService } from '../test-helpers/FakeDatabaseService';
import { FakeSentry } from '../test-helpers/FakeSentry';
import { Job } from '../entity/Job';
import { JobStatus } from '../domains/JobStatus';
import { JobMessage } from '../domains/JobMessage';
import { JobType } from '../domains/JobType';
import { Vertex } from '../entity/Vertex';
import { VertexStatus } from '../domains/VertexStatus';
import { ConvertAction } from '../domains/ConvertAction';
import { Action } from '../domains/Action';
import { ActionType } from '../domains/ActionType';
import { OutputArtifactMeta } from '../domains/OutputArtifactMeta';
import { JobExecutor } from '../JobExecutor';
import { EXEC_MODE_META, EXEC_MODE_NORMAL } from '../TYPES';

function executorStartup(send: (command: HeadBucketCommand | CreateBucketCommand) => Promise<void>) {
    const config = new FakeConfigManager();
    config.storageType = () => 'S3';
    config.s3Config = () => ({ region: 'us-east-1' });
    config.s3publicConfig = () => ({ videoBucket: 'public-videos', imageBucket: 'public-images' });
    config.subtitleArchiveBucket = () => 'private-source';
    config.videoFileTempDir = () => tmpdir();
    const s3 = new S3Service(config);
    Object.assign(s3, { s3Client: { send } });
    const subscriptions: string[] = [];
    const mq: RabbitMQService = {
        initPublisher: async () => undefined,
        initConsumer: async () => undefined,
        consume: async queue => {
            subscriptions.push(queue);
            return queue;
        },
        publish: async () => true
    };
    const start = (mode?: string) => {
        const executor = new JobExecutor(config, new FakeSentry(), mq, null, s3, new FakeDatabaseService(), null);
        executor.execMode = mode;
        return executor.start();
    };
    return { config, start, subscriptions };
}

test('Only normal S3 executors require a private subtitle archive before accepting jobs', async t => {
    const commands: (HeadBucketCommand | CreateBucketCommand)[] = [];
    const { config, start, subscriptions } = executorStartup(async command => { commands.push(command); });
    for (const name of [undefined, '  ', 's3://private-source', 'public-videos', 'public-images']) {
        config.subtitleArchiveBucket = () => name;
        await t.throwsAsync(() => start(), { message: /MIRA_SUBTITLE_ARCHIVE_BUCKET/ });
    }
    t.deepEqual(subscriptions, []);
    t.is(commands.length, 0);
    config.subtitleArchiveBucket = () => 'private-source';
    await start(EXEC_MODE_NORMAL);
    config.subtitleArchiveBucket = () => undefined;
    await start(EXEC_MODE_META);
    config.storageType = () => 'Filesystem';
    await start();
    t.is(commands.length, 1);
    t.true(commands[0] instanceof HeadBucketCommand);
    t.is(commands[0].input.Bucket, 'private-source');
});

test('A missing archive is created before subscribing, including concurrent starts by the same owner', async t => {
    for (const concurrent of [false, true]) {
        let created = false;
        const { start, subscriptions } = executorStartup(async command => {
            t.deepEqual(command.input, { Bucket: 'private-source' });
            if (command instanceof HeadBucketCommand) {
                throw Object.assign(new Error('missing'), { $metadata: { httpStatusCode: 404 } });
            }
            t.true(command instanceof CreateBucketCommand);
            t.deepEqual(subscriptions, []);
            created = true;
            if (concurrent) {
                throw Object.assign(new Error('already owned'), { name: 'BucketAlreadyOwnedByYou' });
            }
        });
        await start();
        t.true(created);
        t.true(subscriptions.length > 0);
    }
});

test('An inaccessible archive or a creation conflict stops the executor before it accepts jobs', async t => {
    for (const status of [403, 404, 500]) {
        const { start, subscriptions } = executorStartup(async command => {
            if (command instanceof HeadBucketCommand) {
                throw Object.assign(new Error('check failed'), { $metadata: { httpStatusCode: status } });
            }
            throw Object.assign(new Error('name taken'), { name: 'BucketAlreadyExists' });
        });
        await t.throwsAsync(() => start(), { message: status === 404 ? 'name taken' : 'check failed' });
        t.deepEqual(subscriptions, []);
    }
});

test('parseS3Url decodes the object key exactly once', (t) => {
    const filename = '[LoliHouse] Saijo no Osewa - 01 [WebRip 1080p HEVC-10bit AAC SRTx2].mkv';

    t.deepEqual(
        S3Service['parseS3Url'](`s3://internal-download-files/${filename}`),
        {bucket: 'internal-download-files', key: filename},
    );
    t.deepEqual(
        S3Service['parseS3Url']('s3://internal-download-files/series/%E6%97%A5%E6%9C%AC%E8%AA%9E.mkv'),
        {bucket: 'internal-download-files', key: 'series/\u65e5\u672c\u8a9e.mkv'},
    );
    t.deepEqual(
        S3Service['parseS3Url']('s3://internal-download-files/literal%2520text.mkv'),
        {bucket: 'internal-download-files', key: 'literal%20text.mkv'},
    );
});

test('getContentType resolves MIME types for video, subtitle, image, and unknown extensions', (t) => {
    t.is(S3Service.getContentType('/tmp/output.mp4'), 'video/mp4');
    t.is(S3Service.getContentType('/tmp/source.MKV'), 'video/x-matroska');
    t.is(S3Service.getContentType('/tmp/zh-Hans.vtt'), 'text/vtt; charset=utf-8');
    t.is(S3Service.getContentType('/tmp/ja.ass'), 'text/x-ssa');
    t.is(S3Service.getContentType('/tmp/en.srt'), 'application/x-subrip');
    t.is(S3Service.getContentType('/tmp/kr.smi'), 'application/x-sami');
    t.is(S3Service.getContentType('/tmp/thumb.png'), 'image/png');
    t.is(S3Service.getContentType('/tmp/keyframes-001.jpg'), 'image/jpeg');
    t.is(S3Service.getContentType('/tmp/font.ttf'), 'font/ttf');
    t.is(S3Service.getContentType('/tmp/track.sup'), 'application/octet-stream');
});

test('upload sets ContentType and target bucket for video, subtitle, and image files', async (t) => {
    const tempDir = await mkdtemp(join(tmpdir(), 'mira-s3-spec-'));
    try {
        const vttPath = join(tempDir, 'sub.zh.vtt');
        const mp4Path = join(tempDir, 'video.mp4');
        const pngPath = join(tempDir, 'thumb.png');
        await writeFile(vttPath, 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n你好\n', 'utf-8');
        await writeFile(mp4Path, Buffer.from([0x00, 0x00, 0x00, 0x18]));
        await writeFile(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

        const config = new FakeConfigManager();
        config.storageType = () => 'S3';
        config.s3Config = () => ({ region: 'us-east-1', credentials: { accessKeyId: 'k', secretAccessKey: 's' } });
        config.s3publicConfig = () => ({ videoBucket: 'public-videos', imageBucket: 'public-images' });

        const sentCommands: PutObjectCommand[] = [];
        const s3Service = new S3Service(config);
        (s3Service as any).s3Client = {
            send: async (cmd: PutObjectCommand) => {
                sentCommands.push(cmd);
                return {};
            }
        };

        const subUri = await s3Service.upload(vttPath, 'subtitle');
        const vidUri = await s3Service.upload(mp4Path, 'video');
        const imgUri = await s3Service.upload(pngPath, 'image');

        t.is(subUri, 's3://public-videos/sub.zh.vtt');
        t.is(vidUri, 's3://public-videos/video.mp4');
        t.is(imgUri, 's3://public-images/thumb.png');

        t.is(sentCommands[0].input.Bucket, 'public-videos');
        t.is(sentCommands[0].input.ContentType, 'text/vtt; charset=utf-8');
        t.is(sentCommands[1].input.Bucket, 'public-videos');
        t.is(sentCommands[1].input.ContentType, 'video/mp4');
        t.is(sentCommands[2].input.Bucket, 'public-images');
        t.is(sentCommands[2].input.ContentType, 'image/png');

        // Prefixing with vertex.id prevents S3 key collisions for external subtitles while avoiding duplicate prefixes
        const unprefixedSubUri = await s3Service.upload(vttPath, 'subtitle', 'vx-uuid-1');
        const alreadyPrefixedPath = join(tempDir, 'vx-uuid-1.mp4');
        await writeFile(alreadyPrefixedPath, Buffer.from([0x00, 0x00, 0x00, 0x18]));
        const alreadyPrefixedUri = await s3Service.upload(alreadyPrefixedPath, 'video', 'vx-uuid-1');

        t.is(unprefixedSubUri, 's3://public-videos/vx-uuid-1-sub.zh.vtt');
        t.is(alreadyPrefixedUri, 's3://public-videos/vx-uuid-1.mp4');
    } finally {
        await rm(tempDir, { recursive: true, force: true });
    }
});

test('S3 delivery and replay keep the source private and preserve every exported subtitle track', async t => {
    const config = new FakeConfigManager();
    config.storageType = () => 'S3';
    config.s3Config = () => ({ region: 'us-east-1', credentials: { accessKeyId: 'k', secretAccessKey: 's' } });
    config.s3publicConfig = () => ({ videoBucket: 'public-videos', imageBucket: 'public-images' });
    const s3 = new S3Service(config);
    const dir = await mkdtemp(join(tmpdir(), 'mira-s3-translation-'));
    t.teardown(() => rm(dir, { recursive: true, force: true }));
    const stored = new Set<string>();
    (s3 as any).s3Client = {
        send: async (cmd: PutObjectCommand | HeadObjectCommand) => {
            const key = `${cmd.input.Bucket}/${cmd.input.Key}`;
            if (cmd instanceof HeadObjectCommand) {
                if (!stored.has(key)) {
                    throw Object.assign(new Error('missing'), { name: 'NotFound' });
                }
            } else {
                stored.add(key);
                for await (const chunk of cmd.input.Body as any) {
                    t.true(chunk.length > 0);
                }
            }
            return {};
        }
    };
    const db = new FakeDatabaseService();
    const job = new Job();
    job.jobMessageId = 'msg';
    job.jobMessage = Object.assign(new JobMessage(), {
        useAgent: true, jobType: JobType.NORMAL_JOB, videoId: 'video', jobId: job.id, id: 'msg', bangumiId: 'series'
    });
    job.status = JobStatus.Finished;
    job.metadata = { thumbnailPath: join(dir, 'thumb.jpg'), keyframeImagePathList: [] } as any;
    const output = (id: string, type: ActionType, outputArtifact: OutputArtifactMeta) => Object.assign(new Vertex(), {
        jobId: job.id, action: Object.assign(new Action(), { id, type, outputArtifact }),
        actionType: type, status: VertexStatus.Finished, outputPath: join(dir, `${id}.${outputArtifact.format}`),
        downstreamVertexIds: type === ActionType.Validate ? [] : ['finish']
    });
    const outputs = [
        output('source', ActionType.Extract, { kind: 'subtitle', origin: 'source', format: 'ass', clientPlayable: false }),
        output('translate', ActionType.TranslateSubtitle, { kind: 'subtitle', origin: 'ai', language: 'zh-Hans', format: 'vtt', clientPlayable: true }),
        output('finish', ActionType.Validate, { kind: 'video', format: 'mp4', clientPlayable: true }),
        output('alternate', ActionType.TranslateSubtitle, { kind: 'subtitle', origin: 'ai', language: 'zh-Hant', format: 'srt', clientPlayable: true })
    ];
    for (const path of [...outputs.map(v => v.outputPath), job.metadata.thumbnailPath]) {
        await writeFile(path, 'test');
    }
    const vertexRepo = db.getVertexRepository();
    await vertexRepo.save([Object.assign(new Vertex(), { jobId: job.id }), ...outputs]);
    db.getJobRepository().getReconcilableFinishedJobs = async () => [job];
    const published: any[] = [];
    const mq: any = { publish: async (_ex, _rk, msg) => { published.push(msg); return true; } };
    const executor = new JobExecutor(config, new FakeSentry(), mq, null, s3, db, null);
    const notify = async () => (executor as any).notifyFinished(job, await vertexRepo.getOutputVertices(job.id));
    const reconciler = new JobReconciliationService(db, mq, config, new FakeSentry(), s3);
    const replay = () => reconciler.reconcileFinishedJobs(['video']);
    for (const name of ['', 'public-images', 'public-videos']) {
        config.subtitleArchiveBucket = () => name;
        await t.throwsAsync(() => notify(), { message: /MIRA_SUBTITLE_ARCHIVE_BUCKET/ });
    }
    t.is(stored.size, 0);
    config.subtitleArchiveBucket = () => 'private-source';
    await notify();
    t.is((await replay()).reconciled, 1);
    t.deepEqual(published[1].processedFiles, published[0].processedFiles);
    const [original, translated, video, alternate] = published[0].processedFiles;
    t.is(original.artifactMeta.origin, 'source');
    t.is(original.fileUri, `s3://private-source/${outputs[0].id}-source.ass`);
    t.is(translated.fileUri, `s3://public-videos/${outputs[1].id}-translate.vtt`);
    t.is(video.fileUri, `s3://public-videos/${outputs[2].id}-finish.mp4`);
    t.is(alternate.fileUri, `s3://public-videos/${outputs[3].id}-alternate.srt`);
    t.is(alternate.artifactMeta.language, 'zh-Hant');
    t.false([...stored].some(key => key.startsWith('public') && key.endsWith('.ass')));
    stored.delete(`private-source/${outputs[0].id}-source.ass`);
    t.is((await replay()).skipped, 1);
    t.is(published.length, 2);
});

test('JobReconciliationService preserves legacy unprefixed S3 keys while resolving prefixed keys when present', async (t) => {
    const config = new FakeConfigManager();
    config.storageType = () => 'S3';
    config.s3Config = () => ({ region: 'us-east-1', credentials: { accessKeyId: 'k', secretAccessKey: 's' } });
    config.s3publicConfig = () => ({ videoBucket: 'public-videos', imageBucket: 'public-images' });

    const existingS3Keys = new Set<string>([
        'release-legacy.mp4',
        'vx-new-release-post106.mp4'
    ]);
    const s3Service = new S3Service(config);
    (s3Service as any).s3Client = {
        send: async (cmd: HeadObjectCommand) => {
            if (cmd instanceof HeadObjectCommand) {
                if (existingS3Keys.has(cmd.input.Key!)) {
                    return {};
                }
                const notFound: any = new Error('NotFound');
                notFound.name = 'NotFound';
                throw notFound;
            }
            return {};
        }
    };

    const db = new FakeDatabaseService();
    const jobRepo = db.getJobRepository();
    const vxRepo = db.getVertexRepository();

    const makeFinishedJob = async (jobId: string, videoId: string, vxId: string, outFilename: string, useAgent: boolean) => {
        const jm = new JobMessage();
        jm.id = `msg-${jobId}`;
        jm.jobId = jobId;
        jm.videoId = videoId;
        jm.bangumiId = 'bgm-1';
        jm.downloadTaskId = 'dl-1';
        jm.jobType = JobType.NORMAL_JOB;
        jm.useAgent = useAgent;

        const job = new Job();
        job.id = jobId;
        job.jobMessageId = jm.id;
        job.jobMessage = jm;
        job.status = JobStatus.Finished;
        job.metadata = { thumbnailPath: '/tmp/thumb.jpg', keyframeImagePathList: [] } as any;
        (job as any).createTime = new Date();
        await jobRepo.save(job);

        const vx = new Vertex();
        vx.id = vxId;
        vx.jobId = jobId;
        vx.status = VertexStatus.Finished;
        vx.outputPath = `/tmp/${outFilename}`;
        vx.downstreamVertexIds = [];
        vx.action = Object.assign(new ConvertAction(), { outputFilename: outFilename });
        await vxRepo.save(vx);
    };

    await makeFinishedJob('job-legacy', 'vid-legacy', 'vx-legacy', 'release-legacy.mp4', false);
    await makeFinishedJob('job-new', 'vid-new', 'vx-new', 'release-post106.mp4', true);
    (jobRepo as any).getReconcilableFinishedJobs = async () => [
        await jobRepo.findOne({ id: 'job-legacy' }),
        await jobRepo.findOne({ id: 'job-new' })
    ];

    const publishedMessages: any[] = [];
    const fakeMq: any = {
        publish: async (_ex: string, _rk: string, msg: any) => {
            publishedMessages.push(msg);
            return true;
        }
    };

    const reconciler = new JobReconciliationService(db, fakeMq, config, new FakeSentry(), s3Service);
    const res = await reconciler.reconcileFinishedJobs(['vid-legacy', 'vid-new']);
    t.is(res.reconciled, 2);

    const legacyMsg = publishedMessages.find((m) => m.videoId === 'vid-legacy');
    const newMsg = publishedMessages.find((m) => m.videoId === 'vid-new');
    t.is(legacyMsg.processedFiles[0].fileUri, 's3://public-videos/release-legacy.mp4');
    t.is(newMsg.processedFiles[0].fileUri, 's3://public-videos/vx-new-release-post106.mp4');
});