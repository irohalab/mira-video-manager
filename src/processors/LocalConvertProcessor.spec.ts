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

import anyTest, { TestFn } from 'ava';
import 'reflect-metadata';
import { execFile } from 'child_process';
import { Container } from 'inversify';
import { tmpdir } from 'os';
import { promisify } from 'util';
import { FakeConfigManager } from '../test-helpers/FakeConfigManager';
import { LocalConvertProcessor } from './LocalConvertProcessor';
import { ConvertAction } from '../domains/ConvertAction';
import { basename, join } from 'path';
import { FileManageService } from '../services/FileManageService';
import { ActionType } from '../domains/ActionType';
import { checkMp4Streamable, getStreamsWithFfprobe, isPlayableContainer } from '../utils/VideoProber';
import {
    bindInjectablesForProcessorTest,
    findTestFontFile,
    prepareJobMessage,
    projectRoot
} from '../test-helpers/helpers';
import { TYPES } from '@irohalab/mira-shared';
import { DatabaseService } from '../services/DatabaseService';
import { Vertex } from '../entity/Vertex';
import { FakeVertexRepository } from '../test-helpers/FakeVertexRepository';
import { ExtractAction } from '../domains/ExtractAction';
import { ExtractTarget } from '../domains/ExtractTarget';
import { ExtractSource } from '../domains/ExtractSource';
import { VertexStatus } from '../domains/VertexStatus';
import { ProfileFactory, ProfileFactoryInitiator } from './profiles/ProfileFactory';
import { TYPES_VM } from '../TYPES';
import { BaseProfile } from './profiles/BaseProfile';
import { ContainerOnlyProfile } from './profiles/ContainerOnlyProfile';
import { ImageSubtitleExtraData, ImageSubtitleProfile } from './profiles/ImageSubtitleProfile';
import { StructuredProfile } from './profiles/StructuredProfile';
import { SoundOnlyProfile } from './profiles/SoundOnlyProfile';
import { VideoOnlyProfile } from './profiles/VideoOnlyProfile';
import { StreamDisposition } from '../domains/Media/StreamDisposition';
import { StreamInfo } from '../domains/Media/StreamInfo';
import { mkdtemp, readdir, rm, stat, writeFile } from 'fs/promises';
import { DefaultExtractor } from './extractors/DefaultExtractor';
import { FontAttachmentExtractor } from './extractors/FontAttachmentExtractor';
import { SubtitleExtractor } from './extractors/SubtitleExtractor';
import { LocalExtractProcessor } from './LocalExtractProcessor';
import { ExtractorFactory, ExtractorInitiator } from './ExtractorFactory';
import { Extractor } from './extractors/Extractor';
import { JobMessage } from '../domains/JobMessage';

const test = anyTest as TestFn<{ container: Container }>;
const exec = promisify(execFile);
let tempDir: string;
let source: string;
const subtitle = 'visible.srt';

test.before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'mira-convert-'));
    source = join(tempDir, 'source.mkv');
    // Both codecs can be remuxed to MP4, but neither is the target of the transcoding profiles.
    await exec('ffmpeg', [
        '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x180:r=5:d=1',
        '-f', 'lavfi', '-i', 'sine=duration=1', '-c:v', 'mpeg4', '-c:a', 'libmp3lame',
        '-disposition:a:0', 'default', source
    ]);
    await writeFile(join(tempDir, subtitle), '1\n00:00:00,000 --> 00:00:01,000\nVisible captions\n');
});

test.after.always(async () => {
    await rm(tempDir, { recursive: true });
});

test.beforeEach((t) => {
    const container = new Container({ autoBindInjectable: true });
    t.context.container = container;
    bindInjectablesForProcessorTest(container);
    container.bind<ProfileFactoryInitiator>(TYPES_VM.ProfileFactory).toFactory<BaseProfile>(ProfileFactory);
    container.get<FakeConfigManager>(TYPES.ConfigManager).profilePath = tempDir;
});

function sourceJob(withSubtitle = false): JobMessage {
    const job = prepareJobMessage('source.mkv', withSubtitle ? [subtitle] : []);
    job.videoFile.fileLocalPath = source;
    if (withSubtitle) {
        job.otherFiles[0].fileLocalPath = join(tempDir, subtitle);
    }
    return job;
}

async function convert(container: Container, job: JobMessage, profile?: string): Promise<string> {
    const fileManager = container.get(FileManageService);
    const repo = container.get<DatabaseService>(TYPES.DatabaseService).getVertexRepository() as FakeVertexRepository;
    const convertAction = new ConvertAction();
    convertAction.profile = profile;
    const vertex = new Vertex();
    vertex.action = convertAction;
    vertex.jobId = job.jobId;
    vertex.actionType = ActionType.Convert;
    for (const file of [job.videoFile, ...(job.otherFiles || [])]) {
        const isVideo = file === job.videoFile;
        const action = new ExtractAction();
        action.extractorId = DefaultExtractor.Id;
        action.extractTarget = isVideo ? ExtractTarget.KeepContainer : ExtractTarget.Subtitle;
        action.extractFrom = isVideo ? ExtractSource.VideoFile : ExtractSource.OtherFiles;
        const upstream = new Vertex();
        upstream.action = action;
        upstream.actionType = ActionType.Extract;
        upstream.jobId = job.jobId;
        upstream.status = VertexStatus.Finished;
        upstream.outputPath = await fileManager.downloadFile(file, job.downloadAppId, job.id);
        repo.addVertex(upstream);
        vertex.upstreamVertexIds.push(upstream.id);
    }
    const processor = container.get(LocalConvertProcessor);
    try {
        await processor.prepare(job, vertex);
        return await processor.process(vertex);
    } finally {
        await processor.dispose();
    }
}

async function streamHash(path: string, stream: 'v' | 'a', codec: 'copy' | 'rawvideo' = 'copy'): Promise<string> {
    const { stdout } = await exec('ffmpeg', [
        '-v', 'error', '-i', path, '-map', `0:${stream}:0`, '-c', codec, '-threads', '1', '-f', 'streamhash', '-'
    ]);
    return stdout;
}

test('Default Profile', async t => {
    const job = prepareJobMessage('test-video-2.mkv', ['test-video-2.ass']);
    const path = await convert(t.context.container, job);
    t.true(await t.context.container.get(FileManageService).checkExists(basename(path), job.id));
    t.true(await isPlayableContainer(path));
});

test('ContainerOnlyProfile remuxes both streams unchanged into MP4', async t => {
    const path = await convert(t.context.container, sourceJob(), ContainerOnlyProfile.profileName);
    t.true(await isPlayableContainer(path));
    t.true(await checkMp4Streamable(path));
    for (const stream of ['v', 'a'] as const) {
        t.is(await streamHash(path, stream), await streamHash(source, stream));
    }
});

test('SoundOnlyProfile encodes AAC and copies the video stream', async t => {
    const path = await convert(t.context.container, sourceJob(), SoundOnlyProfile.profileName);
    const streams = await getStreamsWithFfprobe(path);
    t.true(await checkMp4Streamable(path));
    t.deepEqual(streams.map(s => s.codec_name), ['mpeg4', 'aac']);
    t.is(await streamHash(path, 'v'), await streamHash(source, 'v'));

    // Bound audioFilePath is mapped from input 1 instead of input 0's default stereo stream
    const dualInVideo = join(tempDir, 'dual-in0-eng.mkv');
    const boundJpnAudio = join(tempDir, 'bound-in1-jpn.m4a');
    await exec('ffmpeg', [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'color=black:s=160x120:r=10:d=1',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:d=1',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-ac', '2', '-metadata:s:a:0', 'language=eng',
        dualInVideo
    ]);
    await exec('ffmpeg', [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=22050:d=1',
        '-c:a', 'aac', '-ac', '1', '-metadata:s:a:0', 'language=jpn',
        boundJpnAudio
    ]);

    const fileManager = t.context.container.get(FileManageService);
    const repo = t.context.container.get<DatabaseService>(TYPES.DatabaseService).getVertexRepository() as FakeVertexRepository;
    for (const profileName of ['default', VideoOnlyProfile.profileName, ContainerOnlyProfile.profileName, SoundOnlyProfile.profileName]) {
        const job = prepareJobMessage('dual-in0-eng.mkv', ['bound-in1-jpn.m4a']);
        job.videoFile.fileLocalPath = dualInVideo;
        job.otherFiles[0].fileLocalPath = boundJpnAudio;

        const vVx = new Vertex();
        vVx.action = Object.assign(new ExtractAction(), { id: 'v_in' });
        vVx.actionType = ActionType.Extract;
        vVx.jobId = job.jobId;
        vVx.status = VertexStatus.Finished;
        vVx.outputPath = await fileManager.downloadFile(job.videoFile, job.downloadAppId, job.id);
        repo.addVertex(vVx);

        const aVx = new Vertex();
        aVx.action = Object.assign(new ExtractAction(), { id: 'a_in' });
        aVx.actionType = ActionType.Extract;
        aVx.jobId = job.jobId;
        aVx.status = VertexStatus.Finished;
        aVx.outputPath = await fileManager.downloadFile(job.otherFiles[0], job.downloadAppId, job.id);
        repo.addVertex(aVx);

        const convAct = new ConvertAction();
        convAct.profile = profileName;
        convAct.inputBindings = { video: 'v_in', audio: 'a_in' };
        const convVx = new Vertex();
        convVx.action = convAct;
        convVx.actionType = ActionType.Convert;
        convVx.jobId = job.jobId;
        convVx.upstreamVertexIds = [vVx.id, aVx.id];

        const proc = t.context.container.get(LocalConvertProcessor);
        await proc.prepare(job, convVx);
        const out = await proc.process(convVx);
        await proc.dispose();

        const outStreams = await getStreamsWithFfprobe(out);
        const outAudio: any = outStreams.find(s => s.codec_type === 'audio');
        t.is(outAudio.channels, 1, `Profile ${profileName} should mux bound 1ch input rather than input 0 2ch audio`);
        t.true(await checkMp4Streamable(out), `Profile ${profileName} output should be faststart streamable`);
    }
});

test('VideoOnlyProfile encodes H.264, copies audio, and optionally burns subtitles into the frames', async t => {
    const plain = await convert(t.context.container, sourceJob(), VideoOnlyProfile.profileName);
    const captioned = await convert(t.context.container, sourceJob(true), VideoOnlyProfile.profileName);
    const originalAudio = await streamHash(source, 'a');
    for (const path of [plain, captioned]) {
        const streams = await getStreamsWithFfprobe(path);
        t.deepEqual(streams.map(s => s.codec_name), ['h264', 'mp3']);
        t.is(await streamHash(path, 'a'), originalAudio);
    }
    // Hash decoded pixels, not encoded packets: the caption must change the picture.
    t.not(await streamHash(captioned, 'v', 'rawvideo'), await streamHash(plain, 'v', 'rawvideo'));
});

const baseDisposition: StreamDisposition = {
    default: 0, dub: 0, original: 0, comment: 0, lyrics: 0, karaoke: 0,
    forced: 0, hearing_impaired: 0, visual_impaired: 0, clean_effects: 0,
    attached_pic: 0, timed_thumbnails: 0
};

function pgsSampleStreams(): StreamInfo[] {
    return [
        {
            index: 0,
            codec_type: 'video',
            codec_name: 'h264',
            width: 1920,
            height: 1080,
            pix_fmt: 'yuv420p',
            disposition: { ...baseDisposition, default: 1 }
        },
        {
            index: 1,
            codec_type: 'audio',
            codec_name: 'aac',
            channels: 2,
            disposition: { ...baseDisposition },
            tags: { language: 'jpn', title: 'AAC' }
        },
        {
            index: 2,
            codec_type: 'audio',
            codec_name: 'eac3',
            channels: 2,
            disposition: { ...baseDisposition },
            tags: { language: 'jpn', title: 'Dolby Digital Plus' }
        },
        {
            index: 3,
            codec_type: 'subtitle',
            codec_name: 'hdmv_pgs_subtitle',
            width: 1920,
            height: 1080,
            disposition: { ...baseDisposition },
            tags: { language: 'chi', title: '中文（简体）' }
        },
        {
            index: 4,
            codec_type: 'subtitle',
            codec_name: 'hdmv_pgs_subtitle',
            width: 1920,
            height: 1080,
            disposition: { ...baseDisposition },
            tags: { language: 'chi', title: '中文（繁體）' }
        },
        {
            index: 5,
            codec_type: 'video',
            codec_name: 'png',
            width: 2812,
            height: 3996,
            disposition: { ...baseDisposition, attached_pic: 1 },
            tags: { filename: 'cover.png', mimetype: 'image/png' }
        }
    ];
}

function buildImageSubProfile(
    streamsByPath: Record<string, StreamInfo[]>,
    extraData?: ImageSubtitleExtraData,
    audioFilePath?: string
): ImageSubtitleProfile {
    const action = new ConvertAction();
    action.profile = ImageSubtitleProfile.profileName;
    action.videoFilePath = '/tmp/ep01.mkv';
    action.audioFilePath = audioFilePath;
    return new ImageSubtitleProfile(action, extraData, '', async (input) => streamsByPath[input] || []);
}

test('ImageSubtitleProfile overlays selected PGS stream, ignores attached_pic, and copies AAC audio', async t => {
    const factory = t.context.container.get<ProfileFactoryInitiator>(TYPES_VM.ProfileFactory);
    const factoryAction = new ConvertAction();
    factoryAction.profile = ImageSubtitleProfile.profileName;
    t.true(factory(ImageSubtitleProfile.profileName, factoryAction, { data: {} }) instanceof ImageSubtitleProfile);

    const defaultArgs = await buildImageSubProfile({ '/tmp/ep01.mkv': pgsSampleStreams() }).getCommandArgs();
    t.deepEqual(defaultArgs, [
        '-i', '/tmp/ep01.mkv',
        '-filter_complex', '[0:0][0:3]overlay=eof_action=pass[v]',
        '-map', '[v]',
        '-map', '0:1',
        '-c:v', 'libx264',
        '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart',
        '-c:a', 'copy',
        '-strict', '-2'
    ]);

    const tcArgs = await buildImageSubProfile(
        { '/tmp/ep01.mkv': pgsSampleStreams() },
        { propertyName: 'tags.title', propertyValueRegex: '繁體' }
    ).getCommandArgs();
    t.is(tcArgs[tcArgs.indexOf('-filter_complex') + 1], '[0:0][0:4]overlay=eof_action=pass[v]');

    const streamsWithDefaultSecondSub = pgsSampleStreams();
    streamsWithDefaultSecondSub[4].disposition = { ...baseDisposition, default: 1 };
    const defaultSubArgs = await buildImageSubProfile(
        { '/tmp/ep01.mkv': streamsWithDefaultSecondSub },
        { selectDefault: true }
    ).getCommandArgs();
    t.is(defaultSubArgs[defaultSubArgs.indexOf('-filter_complex') + 1], '[0:0][0:4]overlay=eof_action=pass[v]');
});

test('ImageSubtitleProfile scales mismatched subtitle canvas and encodes non-AAC audio', async t => {
    const streams: StreamInfo[] = [
        { index: 0, codec_type: 'video', codec_name: 'h264', width: 1280, height: 720, disposition: { ...baseDisposition, default: 1 } },
        { index: 1, codec_type: 'audio', codec_name: 'eac3', channels: 2, disposition: { ...baseDisposition, default: 1 } },
        { index: 2, codec_type: 'subtitle', codec_name: 'dvd_subtitle', width: 1920, height: 1080, tags: { language: 'chi' } }
    ];
    const internalAudioArgs = await buildImageSubProfile({ '/tmp/ep01.mkv': streams }).getCommandArgs();
    t.deepEqual(internalAudioArgs, [
        '-i', '/tmp/ep01.mkv',
        '-filter_complex', '[0:2]scale=1280:720[sub];[0:0][sub]overlay=eof_action=pass[v]',
        '-map', '[v]',
        '-map', '0:1',
        '-c:v', 'libx264',
        '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart',
        '-c:a', 'aac',
        '-strict', '-2'
    ]);

    const externalAudioArgs = await buildImageSubProfile(
        {
            '/tmp/ep01.mkv': streams,
            '/tmp/extracted.ac3': [{ index: 0, codec_type: 'audio', codec_name: 'eac3', channels: 2 }]
        },
        {},
        '/tmp/extracted.ac3'
    ).getCommandArgs();
    t.deepEqual(externalAudioArgs.slice(0, 10), [
        '-i', '/tmp/ep01.mkv',
        '-i', '/tmp/extracted.ac3',
        '-filter_complex', '[0:2]scale=1280:720[sub];[0:0][sub]overlay=eof_action=pass[v]',
        '-map', '[v]',
        '-map', '1:0'
    ]);
    t.is(externalAudioArgs[externalAudioArgs.indexOf('-c:a') + 1], 'aac');

    await t.throwsAsync(
        buildImageSubProfile({
            '/tmp/ep01.mkv': [
                { index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
                { index: 1, codec_type: 'subtitle', codec_name: 'ass', tags: { language: 'chi' } }
            ]
        }).getCommandArgs(),
        { message: 'Could not find image-based subtitle track' }
    );
});

test('ImageSubtitleProfile selects matching audio stream across multiple audio tracks', async t => {
    const multiAudioStreams = pgsSampleStreams();
    multiAudioStreams[1].disposition = { ...baseDisposition, default: 1 };
    multiAudioStreams[1].tags = { language: 'chi', title: 'Mandarin AAC' };
    multiAudioStreams[2].tags = { language: 'jpn', title: 'Japanese Dolby Digital Plus' };

    const explicitAudioArgs = await buildImageSubProfile(
        { '/tmp/ep01.mkv': multiAudioStreams },
        { audioPropertyName: 'tags.language', audioPropertyValueRegex: '(jpn|ja)' }
    ).getCommandArgs();
    t.is(explicitAudioArgs[explicitAudioArgs.indexOf('-map', explicitAudioArgs.indexOf('[v]')) + 1], '0:2');
    t.is(explicitAudioArgs[explicitAudioArgs.indexOf('-c:a') + 1], 'aac');

    const defaultWinsArgs = await buildImageSubProfile(
        { '/tmp/ep01.mkv': multiAudioStreams },
        { audioPropertyName: 'tags.language', audioPropertyValueRegex: '(jpn|ja)', audioSelectDefault: true }
    ).getCommandArgs();
    t.is(defaultWinsArgs[defaultWinsArgs.indexOf('-map', defaultWinsArgs.indexOf('[v]')) + 1], '0:1');
    t.is(defaultWinsArgs[defaultWinsArgs.indexOf('-c:a') + 1], 'copy');

    const propertyBeforeDefaultStreams = pgsSampleStreams();
    propertyBeforeDefaultStreams[1].tags = { language: 'jpn', title: 'Japanese AAC' };
    propertyBeforeDefaultStreams[2].disposition = { ...baseDisposition, default: 1 };
    propertyBeforeDefaultStreams[2].tags = { language: 'chi', title: 'Mandarin EAC3' };
    const propertyFirstArgs = await buildImageSubProfile(
        { '/tmp/ep01.mkv': propertyBeforeDefaultStreams },
        { audioPropertyName: 'tags.language', audioPropertyValueRegex: '(jpn|ja)', audioSelectDefault: 'true' }
    ).getCommandArgs();
    t.is(propertyFirstArgs[propertyFirstArgs.indexOf('-map', propertyFirstArgs.indexOf('[v]')) + 1], '0:1');

    const singleAudioFallbackArgs = await buildImageSubProfile(
        {
            '/tmp/ep01.mkv': [
                multiAudioStreams[0],
                { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 2, tags: { language: 'und' } },
                multiAudioStreams[3]
            ]
        },
        { audioPropertyName: 'tags.language', audioPropertyValueRegex: '(jpn|ja)' }
    ).getCommandArgs();
    t.is(singleAudioFallbackArgs[singleAudioFallbackArgs.indexOf('-map', singleAudioFallbackArgs.indexOf('[v]')) + 1], '0:1');

    await t.throwsAsync(
        buildImageSubProfile(
            { '/tmp/ep01.mkv': multiAudioStreams },
            { audioPropertyName: 'tags.language', audioPropertyValueRegex: '^eng$' }
        ).getCommandArgs(),
        { message: 'Could not find audio track that match condition' }
    );
});

test('StructuredProfile and ConvertAction.inputBindings encode with bracketed subtitle path, maxHeight, and stereo downmix', async t => {
    const fileManager = t.context.container.get(FileManageService);
    const repo = t.context.container.get<DatabaseService>(TYPES.DatabaseService).getVertexRepository() as FakeVertexRepository;

    const bracketSubPath = join(tempDir, '[Group] Ep01: Subtitle.srt');
    await writeFile(bracketSubPath, '1\n00:00:00,000 --> 00:00:01,000\nStructured caption\n');

    const job = prepareJobMessage('source.mkv', ['[Group] Ep01: Subtitle.srt']);
    job.videoFile.fileLocalPath = source;
    job.otherFiles[0].fileLocalPath = bracketSubPath;

    const vExtAct = new ExtractAction();
    vExtAct.id = 'v_ext';
    const vExtVx = new Vertex();
    vExtVx.action = vExtAct;
    vExtVx.actionType = ActionType.Extract;
    vExtVx.jobId = job.jobId;
    vExtVx.status = VertexStatus.Finished;
    vExtVx.outputPath = await fileManager.downloadFile(job.videoFile, job.downloadAppId, job.id);
    repo.addVertex(vExtVx);

    const sExtAct = new ExtractAction();
    sExtAct.id = 's_ext';
    const sExtVx = new Vertex();
    sExtVx.action = sExtAct;
    sExtVx.actionType = ActionType.Extract;
    sExtVx.jobId = job.jobId;
    sExtVx.status = VertexStatus.Finished;
    sExtVx.outputPath = await fileManager.downloadFile(job.otherFiles[0], job.downloadAppId, job.id);
    repo.addVertex(sExtVx);

    const convertAction = new ConvertAction();
    convertAction.id = 'conv_struct';
    convertAction.profile = StructuredProfile.profileName;
    convertAction.inputBindings = {
        video: 'v_ext',
        subtitle: 's_ext'
    };
    convertAction.profileExtraData = {
        video: { codec: 'h264', preset: 'veryfast', crf: 23, maxHeight: 120 },
        audio: { codec: 'aac', downmixStereo: true, bitrateKbps: 128 },
        subtitle: { burnIn: true }
    };

    const convVx = new Vertex();
    convVx.action = convertAction;
    convVx.actionType = ActionType.Convert;
    convVx.jobId = job.jobId;
    convVx.upstreamVertexIds = [vExtVx.id, sExtVx.id];

    const processor = t.context.container.get(LocalConvertProcessor);
    await processor.prepare(job, convVx);
    const outPath = await processor.process(convVx);
    await processor.dispose();

    t.true(await isPlayableContainer(outPath));
    const outStreams = await getStreamsWithFfprobe(outPath);
    const vStream: any = outStreams.find(s => s.codec_type === 'video');
    const aStream: any = outStreams.find(s => s.codec_type === 'audio');
    t.is(vStream.codec_name, 'h264');
    t.is(vStream.height, 120);
    t.is(aStream.codec_name, 'aac');
    t.is(aStream.channels, 2);

    // Reject invalid copy + filter combination
    const badAction = new ConvertAction();
    badAction.videoFilePath = source;
    badAction.subtitlePath = bracketSubPath;
    const badProfile = new StructuredProfile(badAction, { video: { codec: 'copy' } });
    await t.throwsAsync(() => badProfile.getCommandArgs(), {
        message: /cannot be combined with video filters/
    });

    // StructuredProfile sampleRate (-ar) and ImageSubtitleProfile 5.1/96kHz downmix/resample
    const resampleAction = new ConvertAction();
    resampleAction.videoFilePath = source;
    const resampleArgs = await new StructuredProfile(resampleAction, {
        video: { codec: 'copy' },
        audio: { codec: 'aac', downmixStereo: true, sampleRate: 48000 }
    }).getCommandArgs();
    t.true(resampleArgs.includes('-ac') && resampleArgs[resampleArgs.indexOf('-ac') + 1] === '2');
    t.true(resampleArgs.includes('-ar') && resampleArgs[resampleArgs.indexOf('-ar') + 1] === '48000');

    const surroundHiResPgsArgs = await buildImageSubProfile({
        '/tmp/ep01.mkv': [
            { index: 0, codec_type: 'video', codec_name: 'hevc', width: 1920, height: 1080 },
            { index: 1, codec_type: 'audio', codec_name: 'flac', channels: 6, sample_rate: '96000' },
            { index: 2, codec_type: 'subtitle', codec_name: 'hdmv_pgs_subtitle', width: 1920, height: 1080, tags: { language: 'chi' } }
        ]
    }).getCommandArgs();
    t.deepEqual(surroundHiResPgsArgs.slice(-8), ['-c:a', 'aac', '-ac', '2', '-ar', '48000', '-strict', '-2']);
});

test('FontAttachmentExtractor + LocalConvertProcessor burns ASS with muxed MKV font, honors forceFontName, and cleans up temp dir', async t => {
    t.context.container.bind<ExtractorInitiator>(TYPES_VM.ExtractorFactory).toFactory<Extractor>(ExtractorFactory);
    const fileManager = t.context.container.get(FileManageService);
    const repo = t.context.container.get<DatabaseService>(TYPES.DatabaseService).getVertexRepository() as FakeVertexRepository;

    const assPath = join(tempDir, 'styled-cht.ass');
    const coverPath = join(tempDir, 'cover.jpg');
    const mkvWithMuxedFont = join(tempDir, 'muxed-font-ep01.mkv');
    const { path: bundledFontPath, name: bundledFontName } = await findTestFontFile();

    await writeFile(
        assPath,
        [
            '[Script Info]',
            'ScriptType: v4.00+',
            'PlayResX: 320',
            'PlayResY: 180',
            '',
            '[V4+ Styles]',
            'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
            `Style: Default,${bundledFontName},42,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,10,10,10,1`,
            '',
            '[Events]',
            'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
            'Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,Test Subtitle'
        ].join('\n'),
        'utf8'
    );
    await exec('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=32x32:d=1', '-frames:v', '1', coverPath]);
    await exec('ffmpeg', [
        '-v', 'error',
        '-f', 'lavfi', '-i', 'color=black:s=320x180:r=5:d=1',
        '-f', 'lavfi', '-i', 'sine=duration=1',
        '-i', assPath,
        '-map', '0:v:0', '-map', '1:a:0', '-map', '2:s:0',
        '-attach', bundledFontPath, '-metadata:s:t:0', 'mimetype=font/ttf', '-metadata:s:t:0', 'filename=MuxedTouFont.ttf',
        '-attach', coverPath, '-metadata:s:t:1', 'mimetype=image/jpeg', '-metadata:s:t:1', 'filename=cover.jpg',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-c:s', 'ass', '-metadata:s:s:0', 'language=chi',
        mkvWithMuxedFont
    ]);

    const job = prepareJobMessage('muxed-font-ep01.mkv');
    job.videoFile.fileLocalPath = mkvWithMuxedFont;
    const localVideo = await fileManager.downloadFile(job.videoFile, job.downloadAppId, job.id);

    // Run real LocalExtractProcessor for video passthrough, ASS subtitle, and FontAttachment
    const runExtract = async (id: string, extractorId: string, extractTarget: ExtractTarget): Promise<Vertex> => {
        const act = new ExtractAction();
        act.id = id;
        act.extractorId = extractorId;
        act.extractFrom = ExtractSource.VideoFile;
        act.extractTarget = extractTarget;
        const vx = new Vertex();
        vx.action = act;
        vx.actionType = ActionType.Extract;
        vx.jobId = job.jobId;
        const extProc = t.context.container.get(LocalExtractProcessor);
        await extProc.prepare(job, vx);
        vx.outputPath = await extProc.process(vx);
        vx.status = VertexStatus.Finished;
        await extProc.dispose();
        repo.addVertex(vx);
        return vx;
    };

    const vVx = await runExtract('v_ext', 'File', ExtractTarget.KeepContainer);
    const sVx = await runExtract('s_ext', SubtitleExtractor.Id, ExtractTarget.Subtitle);
    const fVx = await runExtract('f_ext', FontAttachmentExtractor.Id, ExtractTarget.FontAttachments);

    // Only the font attachment was extracted (cover.jpg ignored)
    const extractedFontFiles = await readdir(fVx.outputPath);
    t.deepEqual(extractedFontFiles, ['MuxedTouFont.ttf']);

    // Burn ASS using the extracted MKV font directory (without forceFontName)
    const convAct = new ConvertAction();
    convAct.id = 'v_conv';
    convAct.profile = VideoOnlyProfile.profileName;
    convAct.inputBindings = { video: 'v_ext', subtitle: 's_ext', fonts: 'f_ext' };
    const convVx = new Vertex();
    convVx.action = convAct;
    convVx.actionType = ActionType.Convert;
    convVx.jobId = job.jobId;
    convVx.upstreamVertexIds = [vVx.id, sVx.id, fVx.id];

    const convLogs: string[] = [];
    const convProc = t.context.container.get(LocalConvertProcessor);
    convProc.registerLogHandler((chunk) => convLogs.push(chunk));
    await convProc.prepare(job, convVx);
    const burnedOut = await convProc.process(convVx);
    await convProc.dispose();

    t.true(convLogs.join('\n').includes(`fontsdir='${fVx.outputPath}'`));
    t.not(await streamHash(burnedOut, 'v', 'rawvideo'), await streamHash(localVideo, 'v', 'rawvideo'));

    // Also verify forceFontName works even when ConfigManager.fontsDir() is empty
    const forceAction = new ConvertAction();
    forceAction.videoFilePath = localVideo;
    forceAction.subtitlePath = sVx.outputPath;
    forceAction.forceFontName = bundledFontName;
    const forceArgs = await new VideoOnlyProfile(forceAction, '').getCommandArgs();
    t.true(forceArgs.includes(`subtitles='${sVx.outputPath}':force_style='Fontname=${bundledFontName}'`));

    // Verify cleanUpFiles cleanly removes the job folder including the nested fonts directory
    await fileManager.cleanUpFiles(job.id);
    await t.throwsAsync(() => stat(fVx.outputPath), { code: 'ENOENT' });
});



