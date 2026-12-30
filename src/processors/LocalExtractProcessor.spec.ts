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
import { Container } from 'inversify';
import { TYPES } from '@irohalab/mira-shared';
import { FakeConfigManager } from '../test-helpers/FakeConfigManager';
import { basename, extname, join } from 'path';
import { tmpdir } from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { bindInjectablesForProcessorTest, findTestFontFile, prepareJobMessage, projectRoot } from '../test-helpers/helpers';
import { TYPES_VM } from '../TYPES';
import { ExtractorFactory, ExtractorInitiator } from './ExtractorFactory';
import { Extractor } from './extractors/Extractor';
import { FileManageService } from '../services/FileManageService';
import { ExtractAction } from '../domains/ExtractAction';
import { ExtractTarget } from '../domains/ExtractTarget';
import { ExtractSource } from '../domains/ExtractSource';
import { LocalExtractProcessor } from './LocalExtractProcessor';
import { Vertex } from '../entity/Vertex';
import { ActionType } from '../domains/ActionType';
import { DefaultExtractor } from './extractors/DefaultExtractor';
import { AudioExtractor } from './extractors/AudioExtractor';
import { FileExtractor } from './extractors/FileExtractor';
import { FontAttachmentExtractor } from './extractors/FontAttachmentExtractor';
import { SubtitleExtractor } from './extractors/SubtitleExtractor';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'fs/promises';
import { JobMessage } from '../domains/JobMessage';
import { getStreamsWithFfprobe } from '../utils/VideoProber';

const test = anyTest as TestFn<{ container: Container }>;
let tempDir: string;
const multiTrackFile = 'multi-track.mkv';

test.before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'mira-extract-'));
    const captions = join(tempDir, 'english.srt');
    await writeFile(captions, '1\n00:00:00,000 --> 00:00:01,000\nEnglish captions\n');
    await promisify(execFile)('ffmpeg', [
        '-v', 'error', '-i', join(projectRoot, 'tests/test-video-with-sub.mkv'),
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-i', captions,
        '-map', '0:v', '-map', '0:a', '-map', '1:a', '-map', '0:s', '-map', '2:s',
        '-c', 'copy', '-c:a:1', 'aac',
        '-metadata:s:a:0', 'language=fra', '-disposition:a:0', '0',
        '-metadata:s:a:1', 'language=eng', '-disposition:a:1', 'default',
        '-metadata:s:s:0', 'language=fra', '-metadata:s:s:1', 'language=eng',
        join(tempDir, multiTrackFile)
    ]);
});

test.after.always(async () => {
    await rm(tempDir, { recursive: true });
});

test.beforeEach((t) => {
    const container = new Container({ autoBindInjectable: true });
    t.context.container = container;
    bindInjectablesForProcessorTest(container);
    container.bind<ExtractorInitiator>(TYPES_VM.ExtractorFactory).toFactory<Extractor>(ExtractorFactory);
    container.get<FakeConfigManager>(TYPES.ConfigManager).profilePath = tempDir;
});

function multiTrackJob(): JobMessage {
    const job = prepareJobMessage(multiTrackFile);
    job.videoFile.fileLocalPath = join(tempDir, multiTrackFile);
    return job;
}

async function extract(container: Container, job: JobMessage, options: Partial<ExtractAction>): Promise<string> {
    const fileManager = container.get(FileManageService);
    for (const file of [job.videoFile, ...(job.otherFiles || [])]) {
        await fileManager.downloadFile(file, job.downloadAppId, job.id);
    }
    const vertex = new Vertex();
    vertex.actionType = ActionType.Extract;
    vertex.action = Object.assign(new ExtractAction(), { extractFrom: ExtractSource.VideoFile }, options);
    vertex.jobId = job.jobId;
    const processor = container.get(LocalExtractProcessor);
    try {
        await processor.prepare(job, vertex);
        return await processor.process(vertex);
    } finally {
        await processor.dispose();
    }
}

function extractAudio(container: Container, extraData: { propertyName?: string; propertyValueRegex?: string; selectDefault?: boolean }) {
    return extract(container, multiTrackJob(), {
        extractorId: AudioExtractor.Id, extractTarget: ExtractTarget.AudioStream, extraData
    });
}

test('Only strict agent selectors disable the legacy single-track fallback for an unmatched index', async t => {
    for (const ExtractorClass of [AudioExtractor, SubtitleExtractor]) {
        const vertex = new Vertex();
        const action = Object.assign(new ExtractAction(), {
            videoFilePath: join(projectRoot, 'tests/test-video-with-sub.mkv'),
            extraData: { propertyName: 'index', propertyValueRegex: '^999$' }
        });
        vertex.action = action;
        vertex.outputPath = 'unused';
        const extractor = new ExtractorClass(vertex, () => undefined);
        const args = await extractor.extractCMD();
        t.regex(args[args.indexOf('-map') + 1], /^0:\d+$/);
        action.extraData.strictIndex = true;
        await t.throwsAsync(() => extractor.extractCMD(), { message: /Could not find track/ });
    }
});

test('AudioExtractor selects audio by a case-insensitive regex on an ffprobe tag', async t => {
    for (const [regex, codec, extension] of [['^FR(A)?$', 'vorbis', '.ogg'], ['^EN(G)?$', 'aac', '.aac']]) {
        const path = await extractAudio(t.context.container, { propertyName: 'tags.language', propertyValueRegex: regex });
        t.is(extname(path), extension);
        const streams = await getStreamsWithFfprobe(path);
        t.deepEqual(streams.map(s => [s.codec_type, s.codec_name]), [['audio', codec]]);
    }
});

test('AudioExtractor selects the stream with the default disposition', async t => {
    const path = await extractAudio(t.context.container, { selectDefault: true });
    t.deepEqual((await getStreamsWithFfprobe(path)).map(s => s.codec_name), ['aac']);
});

test('AudioExtractor selects an earlier property match before a later default stream', async t => {
    const path = await extractAudio(t.context.container, {
        selectDefault: true, propertyName: 'tags.language', propertyValueRegex: '^fra$'
    });
    t.deepEqual((await getStreamsWithFfprobe(path)).map(s => s.codec_name), ['vorbis']);
});

test('SubtitleExtractor extracts the captions matching a nested ffprobe property', async t => {
    const path = await extract(t.context.container, multiTrackJob(), {
        extractorId: SubtitleExtractor.Id, extractTarget: ExtractTarget.Subtitle,
        extraData: { propertyName: 'tags.language', propertyValueRegex: '^EN(G)?$' }
    });
    t.is(extname(path), '.srt');
    t.regex(await readFile(path, 'utf8'), /English captions/);
});

test('SubtitleExtractor does not pick an arbitrary track without a matching property', async t => {
    await t.throwsAsync(extract(t.context.container, multiTrackJob(), {
        extractorId: SubtitleExtractor.Id, extractTarget: ExtractTarget.Subtitle, extraData: {}
    }), { message: 'Could not find track that match condition' });
});

test('FileExtractor passes through the original video path', async t => {
    const job = prepareJobMessage('test-video-2.mkv');
    const path = await extract(t.context.container, job, {
        extractorId: FileExtractor.Id, extractTarget: ExtractTarget.KeepContainer
    });
    t.is(path, t.context.container.get(FileManageService).getLocalPath(job.videoFile.filename, job.id));
});

test('FileExtractor keeps the original video path even when an output filename is requested', async t => {
    const job = prepareJobMessage('test-video-2.mkv');
    const fileManager = t.context.container.get(FileManageService);
    const outputFilename = 'next.mkv';
    const path = await extract(t.context.container, job, {
        extractorId: FileExtractor.Id, extractTarget: ExtractTarget.KeepContainer, outputFilename
    });
    t.is(path, fileManager.getLocalPath(job.videoFile.filename, job.id));
    t.false(await fileManager.checkExists(outputFilename, job.id));
    t.deepEqual(await readFile(path), await readFile(job.videoFile.fileLocalPath));
});

test('FileExtractor filters otherFiles by filename hint before falling back to extension', async t => {
    const job = prepareJobMessage('test-video-2.mkv', ['test-video-1.mp4', 'test-video-with-sub.mkv']);
    const path = await extract(t.context.container, job, {
        extractorId: FileExtractor.Id, extractFrom: ExtractSource.OtherFiles, extractTarget: ExtractTarget.KeepContainer,
        extraData: { fileNameHint: 'WITH-SUB\\.mkv$' }
    });
    t.is(path, t.context.container.get(FileManageService).getLocalPath('test-video-with-sub.mkv', job.id));
});

test('DefaultExtractor extract ass from mkv', async t => {
    const job = prepareJobMessage('test-video-with-sub.mkv');
    const path = await extract(t.context.container, job, {
        extractorId: DefaultExtractor.Id, extractTarget: ExtractTarget.Subtitle, outputExtname: 'ass'
    });
    t.true(await t.context.container.get(FileManageService).checkExists(basename(path), job.id));
});

test('SubtitleExtractor supports exact numeric stream index selection and WebVTT conversion', async t => {
    const streams = await getStreamsWithFfprobe(join(tempDir, multiTrackFile));
    const engSub = streams.find((s) => s.codec_type === 'subtitle' && s.tags?.language === 'eng');
    t.truthy(engSub);

    const path = await extract(t.context.container, multiTrackJob(), {
        extractorId: SubtitleExtractor.Id,
        extractTarget: ExtractTarget.Subtitle,
        outputExtname: 'en.vtt',
        extraData: { propertyName: 'index', propertyValueRegex: `^${engSub.index}$` }
    });
    t.true(path.endsWith('.en.vtt'));
    const text = await readFile(path, 'utf8');
    t.true(text.startsWith('WEBVTT'));
    t.regex(text, /English captions/);
});

test('FontAttachmentExtractor extracts muxed MKV font attachments into a job-local fonts directory', async t => {
    const mkvWithFont = join(tempDir, 'font-attached.mkv');
    const { path: fontPath } = await findTestFontFile();
    await promisify(execFile)('ffmpeg', [
        '-v', 'error',
        '-f', 'lavfi', '-i', 'color=black:s=160x90:r=5:d=1',
        '-f', 'lavfi', '-i', 'sine=duration=1',
        '-attach', fontPath,
        '-metadata:s:t:0', 'mimetype=font/ttf',
        '-metadata:s:t:0', 'filename=CustomFansubFont.ttf',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        mkvWithFont
    ]);

    const job = prepareJobMessage('font-attached.mkv');
    job.videoFile.fileLocalPath = mkvWithFont;

    const fontsDirOut = await extract(t.context.container, job, {
        extractorId: FontAttachmentExtractor.Id,
        extractFrom: ExtractSource.VideoFile,
        extractTarget: ExtractTarget.FontAttachments
    });
    const extractedFiles = await readdir(fontsDirOut);
    t.true(extractedFiles.includes('CustomFansubFont.ttf'));
});

test('SubtitleExtractor extracts embedded MP4 mov_text subtitle stream as .srt', async t => {
    const mp4WithMovText = join(tempDir, 'softsub.mp4');
    const chsSrt = join(tempDir, 'chs.srt');
    await writeFile(chsSrt, '1\n00:00:00,000 --> 00:00:01,000\n简体中文 MP4 内封字幕\n', 'utf8');
    await promisify(execFile)('ffmpeg', [
        '-v', 'error',
        '-f', 'lavfi', '-i', 'color=black:s=160x90:r=5:d=1',
        '-f', 'lavfi', '-i', 'sine=duration=1',
        '-i', chsSrt,
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-c:s', 'mov_text',
        '-metadata:s:s:0', 'language=zho',
        '-movflags', '+faststart',
        mp4WithMovText
    ]);

    const job = prepareJobMessage('softsub.mp4');
    job.videoFile.fileLocalPath = mp4WithMovText;

    const extractedSubPath = await extract(t.context.container, job, {
        extractorId: SubtitleExtractor.Id,
        extractFrom: ExtractSource.VideoFile,
        extractTarget: ExtractTarget.Subtitle,
        extraData: { propertyName: 'tags.language', propertyValueRegex: '(zh|zho|chi)' }
    });
    t.is(extname(extractedSubPath), '.srt');
    t.regex(await readFile(extractedSubPath, 'utf8'), /简体中文 MP4 内封字幕/);
});

