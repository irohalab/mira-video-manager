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

import { execFile } from 'child_process';
import { basename, extname } from 'path';
import { promisify } from 'util';
import { AgentConfig, translationLanguage } from '../../domains/AgentConfig';
import { JobMessage } from '../../domains/JobMessage';
import { JobType } from '../../domains/JobType';
import { MediaProbeResult } from '../../domains/Media/MediaProbeResult';
import { ListeningTrack, ScriptFormat } from '../../domains/TranslateSubtitleAction';
import { readRarSubtitle } from '../../processors/extractors/FileExtractor';
import { S3Service } from '../../services/S3Service';
import { LlmConfig } from '../../TYPES';
import { ConfigManager } from '../../utils/ConfigManager';
import { MediaContainer } from '../../utils/Runtime/MediaContainer';
import { AgentPlanningError } from '../AgentPlanningError';
import { PlanningInput } from '../ConversionPlanningAgent';
import type { ExtractPlanParams } from '../PlanGraphCompiler';
import { SubtitleWorker } from './SubtitleWorker';
import { MAX_SCRIPT_BYTES, readScript } from './TimedText';

export interface ScriptTrack {
    language: string;
    format: ScriptFormat;
    streamIndex?: number;
    fileIndex?: number;
    archiveEntry?: string;
}

export interface VerifiedTranslation {
    config: AgentConfig;
    model: string;
    durationMs: number;
    source: ScriptTrack;
    reference?: ScriptTrack;
    audio?: ListeningTrack;
    listenerConfigured: boolean;
}

export type SubtitlePolicy =
    | { kind: 'translate'; translation: VerifiedTranslation }
    | { kind: 'native'; track: ScriptTrack | { bitmapIndex: number; language: string } }
    | { kind: 'raw' };

const TEXT_CODECS: Record<string, ScriptFormat> = {
    ass: 'ass', ssa: 'ssa', mov_text: 'srt', subrip: 'srt', srt: 'srt', webvtt: 'vtt'
};
const SCRIPT_EXT = /\.(ass|ssa|srt|vtt)$/i;
const BITMAP = /^(?:hdmv_pgs_subtitle|pgs|dvd_subtitle|dvb_subtitle|dvbsub|xsub|dvb_teletext)$/i;
const PARTIAL = /\b(?:forced|signs?|songs?|lyrics?|karaoke|commentary)\b|看板|仅歌词|特效字幕/i;
const FORCE_AI = /^(?:\[force-ai-translation\]|(?:always (?:use )?|force )(?:an? )?ai (?:subtitle )?translation\b|(?:prefer|use) ai (?:subtitle )?translation(?:$|[, ]*(?:even |instead of |over ))|(?:强制|始终)使用\s*AI\s*翻译)/i;
const run = promisify(execFile);

export function allowsTranslation(job: JobMessage): boolean {
    return job.useAgent === true && job.jobType === JobType.NORMAL_JOB && job.agentConfig?.allowAiTranslation === true;
}

export function translationDurationMs(media: MediaContainer): number {
    return Math.round((Number(media.getDefaultVideoStreamInfo()?.duration) || media.getDuration()) * 1000);
}

export function retranslationSource(job: JobMessage, config: ConfigManager) {
    if (job.operation !== 'retranslate' || !allowsTranslation(job) || config.storageType() !== 'S3' ||
        !job.videoId || !job.bangumiId || translationLanguage(job.agentConfig.targetSubtitleLanguage) !== job.targetSubtitleLanguage) {
        throw new Error('Retranslation requires an authorized S3 job for the selected language.');
    }
    if (!config.llmConfig().listenerModel) {
        throw new Error('Retranslation requires an audio listener.');
    }
    const source = job.otherFiles?.[0];
    const meta = source?.artifactMeta;
    if (job.otherFiles?.length !== 1 || meta?.kind !== 'subtitle' || meta.origin !== 'source' ||
        meta.clientPlayable !== false || !meta.language?.trim() || !SCRIPT_EXT.test(`.${meta.format}`) ||
        !source.fileUri?.startsWith(`s3://${S3Service.archiveBucket(config)}/`) ||
        !job.videoFile?.fileUri?.startsWith(`s3://${config.s3publicConfig().videoBucket}/`) ||
        [source, job.videoFile].some(file => !file.filename || /^[.]|[\\/\x00]/.test(file.filename)) ||
        extname(source.filename).toLowerCase() !== `.${meta.format}` || source.filename === job.videoFile.filename) {
        throw new Error('Expected a saved video and one private archived subtitle with language and format.');
    }
    return source;
}

export function indexSelector(index: number) {
    return { propertyName: 'index', propertyValueRegex: `^${index}$`, selectDefault: false, strictIndex: true };
}

export function scriptExtraction(track: ScriptTrack): ExtractPlanParams {
    if (track.streamIndex !== undefined) {
        return {
            extractorId: 'Subtitle', extractFrom: 'VideoFile', extractTarget: 'Subtitle',
            outputExtname: track.format, extraData: indexSelector(track.streamIndex)
        };
    }
    return {
        extractorId: 'File', extractFrom: track.archiveEntry ? 'Archive' : 'OtherFiles', extractTarget: 'Subtitle',
        outputExtname: track.format, extraData: { subtitleFileIndex: track.fileIndex, archiveEntry: track.archiveEntry }
    };
}

function taggedLanguage(hint: string): string {
    if (/\b(zh[-_](hans|cn|sg)|chs|sc|simplified)\b|简体|簡體|简中|简日|簡日/i.test(hint)) {
        return 'zh-Hans';
    }
    if (/\b(zh[-_](hant|tw|hk)|cht|tc|traditional)\b|繁体|繁體|繁中|繁日/i.test(hint)) {
        return 'zh-Hant';
    }
    if (/\b(ja|jpn|jp|japanese)\b|日本語|日语/i.test(hint)) {
        return 'ja';
    }
    if (/\b(zh|chi|zho|chinese)\b|中文/i.test(hint)) {
        return 'zh';
    }
    if (/\b(en|eng|english)\b/i.test(hint)) {
        return 'en';
    }
    const code = /(?:^|[. ])([a-z]{2,3})(?:[. ]|$)/i.exec(hint)?.[1];
    return code ? Intl.getCanonicalLocales(code)[0] : 'und';
}

export function selectListeningTrack(probe: MediaProbeResult): ListeningTrack {
    const audio = probe.streams.filter(s => s.codec_type === 'audio' && !s.disposition?.comment &&
        !s.disposition?.visual_impaired && !s.disposition?.clean_effects && !/commentary|audio description|解说|副音声/i.test(s.tags?.title || ''))
        .map(s => {
            const language = taggedLanguage(`${s.tags?.language || ''} ${s.tags?.title || ''}`);
            const original = !!s.disposition?.original;
            const dub = !!s.disposition?.dub || /\bdub(?:bed)?\b/i.test(s.tags?.title || '') ||
                (!original && language !== 'ja' && language !== 'und');
            const score = (original ? 8 : 0) + (language === 'ja' ? 4 : 0) + (dub ? 0 : 2) + (s.disposition?.default || 0);
            return { s, language, dub, score };
        }).sort((a, b) => b.score - a.score)[0];
    if (!audio) {
        throw new AgentPlanningError('MISSING_REQUIRED_STREAM', 'Listener requires a non-commentary audio track');
    }
    const start = Number(probe.format?.start_time || 0);
    const offsetMs = Math.round((Number(audio.s.start_time ?? start) - start) * 1000);
    if (!Number.isFinite(offsetMs)) {
        throw new AgentPlanningError('UNSUPPORTED_MEDIA_CAPABILITY', 'Unknown audio time origin');
    }
    return { index: audio.s.index, language: audio.language, dub: audio.dub, offsetMs };
}

function episodeOf(stem: string): string {
    return /(?:^|[\s._\[-])(?:s\d{1,2}e|ep?|第)(\d{1,3})(?:v\d+)?(?:$|[话話集\]\s._-])/i.exec(stem)?.[1] ||
        /(?:^|[\s._\[-])(\d{1,3})(?:v\d+)?(?:$|[\]\s._-])/.exec(stem)?.[1];
}

function episodeMatch(filename: string, episode: string, video: string, archive: boolean): boolean {
    const stem = basename(filename, extname(filename));
    const videoStem = basename(video, extname(video));
    const expected = episode || episodeOf(videoStem);
    const episodeNumber = episodeOf(stem);
    if (episodeNumber && expected) {
        return +episodeNumber === +expected;
    }
    return !archive || stem === videoStem || stem.startsWith(videoStem + '.');
}

export async function inspectSubtitlePolicy(input: PlanningInput, probe: MediaProbeResult, llm: LlmConfig,
                                            signal: AbortSignal, planWorker?: SubtitleWorker): Promise<SubtitlePolicy> {
    const job = input.jobMessage;
    const config = job.agentConfig || {};
    const media = new MediaContainer(probe);
    if (!media.audioStreamCount()) {
        throw new AgentPlanningError('MISSING_REQUIRED_STREAM', 'The input video has no audio stream');
    }
    const permitted = allowsTranslation(job);
    if (!permitted && !config.subtitleRequired) {
        return;
    }
    const durationMs = translationDurationMs(media);
    const target = config.targetSubtitleLanguage;
    const candidates: { track: ScriptTrack; count: number }[] = [];
    const bitmaps: { bitmapIndex: number; language: string }[] = [];
    await using localWorker = planWorker ? undefined : new SubtitleWorker(signal);
    const worker = planWorker ?? localWorker;
    let foundAny = false;
    const sample = async (track: ScriptTrack, read: () => Promise<Buffer>) => {
        try {
            signal.throwIfAborted();
            const script = { bytes: await read(), format: track.format, language: track.language };
            const result = await worker.run({ type: 'inspect', source: script, durationMs });
            if (result) {
                track.language = result.language;
                candidates.push({ track, count: result.count });
            }
        } catch {
            signal.throwIfAborted();
            input.logger?.warn('Rejected unreadable or mistimed subtitle candidate');
        }
    };
    for (const stream of probe.streams.filter(s => s.codec_type === 'subtitle')) {
        foundAny = true;
        const title = stream.tags?.title || '';
        if (stream.disposition?.forced || stream.disposition?.comment || stream.disposition?.lyrics ||
            (PARTIAL.test(title) && !/\b(?:full|dialogue)\b/i.test(title))) {
            continue;
        }
        const language = taggedLanguage(`${stream.tags?.language || ''} ${stream.tags?.title || ''}`);
        const format = TEXT_CODECS[stream.codec_name];
        if (BITMAP.test(stream.codec_name)) {
            bitmaps.push({ bitmapIndex: stream.index, language });
        } else if (format) {
            const muxer = format === 'vtt' ? 'webvtt' : format === 'ssa' ? 'ass' : format;
            await sample({ format, language, streamIndex: stream.index }, async () => {
                const result = await run('ffmpeg', ['-nostdin', '-v', 'error', '-i', input.videoLocalPath,
                    '-map', `0:${stream.index}`, '-f', muxer, '-'], {
                    encoding: 'buffer', maxBuffer: MAX_SCRIPT_BYTES, signal, timeout: 15000
                });
                return result.stdout;
            });
        }
    }
    for (const [fileIndex, file] of (input.otherLocalPaths || []).entries()) {
        const archive = /\.rar$/i.test(file.filename);
        let filenames = [file.filename];
        if (archive) {
            try {
                const { stdout } = await run('unrar', ['lb', '-p-', file.localPath], { signal, timeout: 5000 });
                filenames = stdout.split(/\r?\n/);
            } catch {
                signal.throwIfAborted();
                input.logger?.warn('Could not list subtitle archive');
                continue;
            }
        }
        for (const name of filenames.filter(n => SCRIPT_EXT.test(n))) {
            foundAny = true;
            if (PARTIAL.test(basename(name)) ||
                !episodeMatch(name, job.fileMapping?.episodeNo, job.videoFile.filename, archive)) {
                continue;
            }
            const format = extname(name).slice(1).toLowerCase() as ScriptFormat;
            const language = taggedLanguage(basename(name, extname(name)));
            await sample({ format, language, fileIndex, archiveEntry: archive ? name : undefined },
                () => archive ? readRarSubtitle(file.localPath, name, signal) : readScript(file.localPath, signal));
        }
    }
    const requested = target && translationLanguage(target);
    const priority = requested && requested !== 'zh'
        ? [/^zh-(CN|SG)$/.test(requested) ? 'zh-Hans' : /^zh-(TW|HK)$/.test(requested) ? 'zh-Hant' : requested]
        : ['zh-Hans', 'zh-Hant', 'zh'];
    candidates.sort((a, b) => b.count - a.count);
    const tracks = candidates.map(c => c.track);
    const native = priority.map(lang => [...tracks, ...bitmaps].find(t => t.language === lang)).find(Boolean);
    const instructions = (config.requirement || '').split(/[.;。\n]/).map(s => s.trim());
    const force = permitted && instructions.some(s => FORCE_AI.test(s));
    if (native && !force) {
        return { kind: 'native', track: native };
    }
    const sources = tracks.filter(track => !priority.includes(track.language));
    const source = sources.find(s => s.language === 'en') || sources.find(s => s.language === 'ja') || sources[0];
    if (permitted && source) {
        return {
            kind: 'translate',
            translation: {
                config, model: llm.translationModel, durationMs, source,
                reference: source.language === 'ja' ? undefined : sources.find(s => s.language === 'ja'),
                listenerConfigured: !!llm.listenerModel,
                audio: llm.listenerModel ? selectListeningTrack(probe) : undefined
            }
        };
    }
    const rawAllowed = instructions.some(s => /^(?:(?:allow|permit|accept) (?:raw|unsubtitled)|允许无字幕)/i.test(s));
    if (config.subtitleRequired || force || (foundAny && !rawAllowed)) {
        throw new AgentPlanningError('MISSING_REQUIRED_STREAM', 'No usable target subtitle or permitted, complete timed script');
    }
    return { kind: 'raw' };
}
