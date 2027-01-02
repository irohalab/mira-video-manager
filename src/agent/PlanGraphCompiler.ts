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

import { ActionMap } from '../domains/ActionMap';
import { ActionType } from '../domains/ActionType';
import { AgentConfig, translationLanguage } from '../domains/AgentConfig';
import { ConvertAction, ConvertInputRole } from '../domains/ConvertAction';
import { ExtractAction } from '../domains/ExtractAction';
import { ExtractSource } from '../domains/ExtractSource';
import { ExtractTarget } from '../domains/ExtractTarget';
import { OutputArtifactFormat, OutputArtifactMeta } from '../domains/OutputArtifactMeta';
import { ListeningTrack, TranslateSubtitleAction } from '../domains/TranslateSubtitleAction';
import { ValidateAction } from '../domains/ValidateAction';
import { AudioExtractor } from '../processors/extractors/AudioExtractor';
import { DefaultExtractor } from '../processors/extractors/DefaultExtractor';
import { FileExtractor } from '../processors/extractors/FileExtractor';
import { FontAttachmentExtractor } from '../processors/extractors/FontAttachmentExtractor';
import { SubtitleExtractor } from '../processors/extractors/SubtitleExtractor';
import { ContainerOnlyProfile } from '../processors/profiles/ContainerOnlyProfile';
import { DefaultProfile } from '../processors/profiles/DefaultProfile';
import { ImageSubtitleProfile } from '../processors/profiles/ImageSubtitleProfile';
import { SoundOnlyProfile } from '../processors/profiles/SoundOnlyProfile';
import { StructuredProfile } from '../processors/profiles/StructuredProfile';
import { VideoOnlyProfile } from '../processors/profiles/VideoOnlyProfile';
import { indexSelector, scriptExtraction, VerifiedTranslation } from './translation/SubtitlePolicy';

export interface PlannedNodeInput {
    role: ConvertInputRole | 'referenceSubtitle';
    fromNodeId: string;
}

export interface ExtractPlanParams {
    extractorId: 'File' | 'Audio' | 'Subtitle' | 'FontAttachment' | 'Default';
    extractFrom: 'VideoFile' | 'Archive' | 'OtherFiles';
    extractTarget: 'KeepContainer' | 'AudioStream' | 'Subtitle' | 'FontAttachments';
    outputExtname?: string;
    extraData?: Record<string, any>;
}

export interface ConvertPlanParams {
    profile: 'container_only' | 'sound_only' | 'video_only' | 'default' | 'image_subtitle' | 'structured';
    profileExtraData?: any;
    forceFontName?: string;
}

export interface ValidatePlanParams {
    requireStreamable?: boolean;
}

export interface PlannedNode {
    id: string;
    type: 'extract' | 'convert' | 'validate' | 'translate_subtitle';
    inputs?: PlannedNodeInput[];
    outputArtifact?: OutputArtifactMeta;
    params?: ExtractPlanParams | ConvertPlanParams | ValidatePlanParams | Record<string, any>;
}

export interface CompilePlanResult {
    valid: boolean;
    actionMap?: ActionMap;
    warnings?: string[];
    errors?: string[];
}

const NODE_ID_REGEX = /^[A-Za-z0-9_-]{1,48}$/;

const VALID_EXTRACTORS = new Set<string>([
    FileExtractor.Id,
    AudioExtractor.Id,
    SubtitleExtractor.Id,
    FontAttachmentExtractor.Id,
    DefaultExtractor.Id
]);

const VALID_EXTRACT_SOURCES = new Set<string>([
    ExtractSource.VideoFile,
    ExtractSource.Archive,
    ExtractSource.OtherFiles
]);

const VALID_EXTRACT_TARGETS = new Set<string>([
    ExtractTarget.KeepContainer,
    ExtractTarget.AudioStream,
    ExtractTarget.Subtitle,
    ExtractTarget.FontAttachments
]);

const VALID_PROFILES = new Set<string>([
    ContainerOnlyProfile.profileName,
    SoundOnlyProfile.profileName,
    VideoOnlyProfile.profileName,
    DefaultProfile.profileName,
    ImageSubtitleProfile.profileName,
    StructuredProfile.profileName
]);

const VALID_ROLES = new Set<string>(['video', 'audio', 'subtitle', 'fonts']);
const CLIENT_SUBTITLE_FORMATS = new Set<string>(['srt', 'vtt']);
const ALL_SUBTITLE_FORMATS = new Set<string>(['srt', 'vtt', 'ass', 'ssa']);

function normalizeExt(ext?: string): string | undefined {
    if (!ext || typeof ext !== 'string') {
        return undefined;
    }
    const cleaned = ext.trim().replace(/^\.+/, '').toLowerCase();
    return cleaned || undefined;
}

/**
 * Deterministic compiler from unidirectional PlannedNode[] emitted by the LLM
 * into a validated bidirectional ActionMap ready for VertexManagerImpl.
 */
export function compilePlanToActionMap(nodes: PlannedNode[], translation?: VerifiedTranslation): CompilePlanResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!Array.isArray(nodes) || nodes.length === 0) {
        return { valid: false, errors: ['Plan must contain a non-empty nodes array'] };
    }

    if (translation) {
        const { source, reference } = translation;
        if (translation.config.allowAiTranslation !== true || !source || !translation.model ||
            !ALL_SUBTITLE_FORMATS.has(source.format) || (reference && (!ALL_SUBTITLE_FORMATS.has(reference.format) ||
                (source.streamIndex === reference.streamIndex && source.fileIndex === reference.fileIndex &&
                source.archiveEntry === reference.archiveEntry))) ||
            translation.listenerConfigured !== Boolean(translation.audio)) {
            return { valid: false, errors: ['Translation is not permitted or listener input is missing'] };
        }
        nodes = completeTranslationGraph(nodes, translation);
    }
    const translator = nodes.find(n => n?.type === 'translate_subtitle');
    const validator = nodes.find(n => n?.type === 'validate');
    if (translator && !translation) {
        return { valid: false, errors: ['translate_subtitle requires explicit permission and a verified missing-target policy'] };
    }
    if (translation && (nodes.filter(n => n?.type === 'translate_subtitle').length !== 1 ||
        nodes.filter(n => n?.type === 'validate').length !== 1 || nodes.filter(n => n?.type === 'convert').length > 1)) {
        return { valid: false, errors: ['Translation requires a single video producer and one final validator'] };
    }

    const nodeById = new Map<string, PlannedNode>();
    for (let idx = 0; idx < nodes.length; idx++) {
        const node = nodes[idx];
        if (!node || typeof node !== 'object') {
            errors.push(`nodes[${idx}] must be an object`);
            continue;
        }
        if (typeof node.id !== 'string' || !NODE_ID_REGEX.test(node.id) || node.id in Object.prototype) {
            errors.push(`nodes[${idx}].id "${node.id}" must match /^[A-Za-z0-9_-]{1,48}$/`);
            continue;
        }
        if (nodeById.has(node.id)) {
            errors.push(`Duplicate node id "${node.id}"`);
            continue;
        }
        if ((node.inputs !== undefined && !Array.isArray(node.inputs)) || node.inputs?.some(i => !i || typeof i.fromNodeId !== 'string')) {
            errors.push(`Invalid inputs for "${node.id}"`);
        }
        if (translation && node.outputArtifact) {
            errors.push('Artifact metadata is controlled by the executor');
        }
        if (node.type !== 'extract' && node.type !== 'convert' && node.type !== 'validate' && node.type !== 'translate_subtitle') {
            errors.push(`Node "${node.id}" has unsupported type "${(node as any).type}"`);
            continue;
        }
        nodeById.set(node.id, node);
    }

    if (errors.length > 0) {
        return { valid: false, errors };
    }

    // Validate edges and per-node parameters
    const inDegree = new Map<string, number>();
    const downstreamRefs = new Map<string, string[]>();
    for (const id of nodeById.keys()) {
        inDegree.set(id, 0);
        downstreamRefs.set(id, []);
    }

    for (const node of nodeById.values()) {
        const inputs = Array.isArray(node.inputs) ? node.inputs : [];
        if (node.type === 'extract') {
            if (inputs.length > 0) {
                errors.push(`Extract node "${node.id}" must be a root node and cannot declare inputs`);
            }
            const p = (node.params || {}) as ExtractPlanParams;
            if (!VALID_EXTRACTORS.has(p.extractorId)) {
                errors.push(`Extract node "${node.id}" has invalid extractorId "${p.extractorId}"`);
            }
            if (!VALID_EXTRACT_SOURCES.has(p.extractFrom)) {
                errors.push(`Extract node "${node.id}" has invalid extractFrom "${p.extractFrom}"`);
            }
            if (!VALID_EXTRACT_TARGETS.has(p.extractTarget)) {
                errors.push(`Extract node "${node.id}" has invalid extractTarget "${p.extractTarget}"`);
            }
            if (p.extractorId === AudioExtractor.Id && (p.extractFrom !== ExtractSource.VideoFile || p.extractTarget !== ExtractTarget.AudioStream)) {
                errors.push(`Extract node "${node.id}" with extractorId="Audio" requires extractFrom="VideoFile" and extractTarget="AudioStream"`);
            }
            if (p.extractorId === SubtitleExtractor.Id && (p.extractFrom !== ExtractSource.VideoFile || p.extractTarget !== ExtractTarget.Subtitle)) {
                errors.push(`Extract node "${node.id}" with extractorId="Subtitle" requires extractFrom="VideoFile" and extractTarget="Subtitle"`);
            }
            if (p.extractorId === FontAttachmentExtractor.Id && (p.extractFrom !== ExtractSource.VideoFile || p.extractTarget !== ExtractTarget.FontAttachments)) {
                errors.push(`Extract node "${node.id}" with extractorId="FontAttachment" requires extractFrom="VideoFile" and extractTarget="FontAttachments"`);
            }
            if (p.extractorId === FileExtractor.Id && p.extractFrom === ExtractSource.VideoFile && p.extractTarget !== ExtractTarget.KeepContainer) {
                errors.push(`Extract node "${node.id}" with extractorId="File" and extractFrom="VideoFile" only supports extractTarget="KeepContainer"`);
            }
            if (p.extractorId === FileExtractor.Id && p.extractFrom === ExtractSource.Archive &&
                !p.extraData?.archiveFileNameHint && !(translation && p.extraData?.archiveEntry)) {
                errors.push(`Extract node "${node.id}" with extractFrom="Archive" requires params.extraData.archiveFileNameHint`);
            }
            if (p.outputExtname !== undefined && !/^[a-z0-9]{1,10}$/.test(normalizeExt(p.outputExtname) || '')) {
                errors.push(`Invalid extension on "${node.id}"`);
            }
        } else if (node.type === 'translate_subtitle') {
            const expected = translationInputs(translation);
            const seen = new Set<string>();
            for (const inp of inputs) {
                const parent = nodeById.get(inp.fromNodeId);
                const spec = expected.get(inp.role);
                if (!spec || seen.has(inp.role) || parent?.type !== 'extract' ||
                    !matchesSelectedInput(parent.params as ExtractPlanParams, spec)) {
                    errors.push(`Invalid, duplicate or unverified translation input "${inp.role}"`);
                    continue;
                }
                seen.add(inp.role);
                downstreamRefs.get(parent.id).push(node.id);
            }
            if (seen.size !== expected.size || new Set(inputs.map(i => i.fromNodeId)).size !== expected.size) {
                errors.push('Missing or duplicate translation extraction');
            }
            inDegree.set(node.id, seen.size);
        } else if (node.type === 'convert') {
            const p = (node.params || {}) as ConvertPlanParams;
            const profile = p.profile || DefaultProfile.profileName;
            if (!VALID_PROFILES.has(profile)) {
                errors.push(`Convert node "${node.id}" has unsupported profile "${profile}"`);
            }

            const seenRoles = new Set<string>();
            for (const inp of inputs) {
                if (!inp || !VALID_ROLES.has(inp.role)) {
                    errors.push(`Convert node "${node.id}" has invalid input role "${inp?.role}"`);
                    continue;
                }
                if (seenRoles.has(inp.role)) {
                    errors.push(`Convert node "${node.id}" declares duplicate input role "${inp.role}"`);
                    continue;
                }
                seenRoles.add(inp.role);

                const upNode = nodeById.get(inp.fromNodeId);
                if (!upNode) {
                    errors.push(`Convert node "${node.id}" references missing fromNodeId "${inp.fromNodeId}"`);
                    continue;
                }
                inDegree.set(node.id, (inDegree.get(node.id) || 0) + 1);
                downstreamRefs.get(upNode.id)!.push(node.id);

                if (upNode.type === 'convert') {
                    errors.push(`Convert node "${node.id}" cannot take upstream Convert node "${upNode.id}" (multi-generation video re-encoding is disallowed)`);
                    continue;
                }
                if (upNode.type !== 'extract') {
                    errors.push(`Convert node "${node.id}" input "${inp.role}" must come from an extract node, got "${upNode.type}"`);
                    continue;
                }
                const upParams = (upNode.params || {}) as ExtractPlanParams;
                if (inp.role === 'video' && upParams.extractTarget !== ExtractTarget.KeepContainer) {
                    errors.push(`Convert node "${node.id}" video input "${upNode.id}" must have extractTarget="KeepContainer"`);
                }
                if (translation && inp.role === 'video' && (upParams.extractFrom !== 'VideoFile' || upParams.extractorId !== 'File')) {
                    errors.push('Translated video must come from the inspected video file');
                }
                if (inp.role === 'audio' && upParams.extractTarget !== ExtractTarget.AudioStream) {
                    errors.push(`Convert node "${node.id}" audio input "${upNode.id}" must have extractTarget="AudioStream"`);
                }
                if (inp.role === 'subtitle' && upParams.extractTarget !== ExtractTarget.Subtitle) {
                    errors.push(`Convert node "${node.id}" subtitle input "${upNode.id}" must have extractTarget="Subtitle"`);
                }
                if (inp.role === 'fonts' && upParams.extractTarget !== ExtractTarget.FontAttachments) {
                    errors.push(`Convert node "${node.id}" fonts input "${upNode.id}" must have extractTarget="FontAttachments"`);
                }
            }

            if (!seenRoles.has('video')) {
                errors.push(`Convert node "${node.id}" must declare a "video" input`);
            }
            if (translation && (seenRoles.has('subtitle') || seenRoles.has('fonts') || profile === 'image_subtitle' ||
                p.profileExtraData?.subtitle?.burnIn || p.forceFontName)) {
                errors.push('Translation requires a clean video branch without subtitle burn-in');
            }
            if (profile === ImageSubtitleProfile.profileName && seenRoles.has('subtitle')) {
                errors.push(
                    `Convert node "${node.id}" uses profile="image_subtitle", which overlays embedded bitmap subtitles ` +
                    `directly from the video container; remove the upstream "subtitle" extract input`
                );
            }
            if ((profile === ContainerOnlyProfile.profileName || profile === SoundOnlyProfile.profileName) &&
                (seenRoles.has('subtitle') || seenRoles.has('fonts'))) {
                errors.push(
                    `Convert node "${node.id}" uses profile="${profile}" (-c:v copy) and cannot burn in upstream subtitles or fonts; ` +
                    `use "video_only", "default", or "structured" to burn subtitles into the video`
                );
            }
        } else if (node.type === 'validate') {
            if (inputs.length > 1) {
                errors.push(`Validate node "${node.id}" accepts at most 1 input (role="video")`);
            } else if (inputs.length === 1) {
                const inp = inputs[0];
                if (inp.role !== 'video') {
                    errors.push(`Validate node "${node.id}" input must use role="video"`);
                }
                const upNode = nodeById.get(inp.fromNodeId);
                if (!upNode) {
                    errors.push(`Validate node "${node.id}" references missing fromNodeId "${inp.fromNodeId}"`);
                } else {
                    inDegree.set(node.id, (inDegree.get(node.id) || 0) + 1);
                    downstreamRefs.get(upNode.id)!.push(node.id);
                    const up = upNode.params as ExtractPlanParams;
                    const isPassthrough = translation && upNode.type === 'extract' && up?.extractorId === 'File' &&
                        up.extractFrom === 'VideoFile' && up.extractTarget === 'KeepContainer';
                    if (upNode.type !== 'convert' && !isPassthrough) {
                        errors.push(
                            `Validate node "${node.id}" with upstream input must follow a "convert" node ` +
                            `(for passthrough validation of an already playable MP4, omit inputs on validate)`
                        );
                    }
                }
            } else if (translation) {
                errors.push('A translation join requires a video input');
            }
        }
    }

    if (translation) {
        // The join is a scheduling edge, never a data input to ffprobe.
        downstreamRefs.get(translator.id).push(validator.id);
        inDegree.set(validator.id, inDegree.get(validator.id) + 1);
        for (const [id, children] of downstreamRefs) {
            if (children.length !== (id === validator.id ? 0 : 1)) {
                errors.push(`Translation node "${id}" must have exactly one child unless it is the final validator`);
            }
        }
    }

    if (errors.length > 0) {
        return { valid: false, errors };
    }

    // Cycle check via Kahn's topological sort
    const queue: string[] = [];
    for (const [id, deg] of inDegree.entries()) {
        if (deg === 0) {
            queue.push(id);
        }
    }
    let visitedCount = 0;
    while (queue.length > 0) {
        const cur = queue.shift()!;
        visitedCount++;
        for (const nxt of downstreamRefs.get(cur) || []) {
            const nextDeg = (inDegree.get(nxt) || 0) - 1;
            inDegree.set(nxt, nextDeg);
            if (nextDeg === 0) {
                queue.push(nxt);
            }
        }
    }
    if (visitedCount !== nodeById.size) {
        return { valid: false, errors: ['Planned graph contains a cycle; ActionMap must be a DAG'] };
    }

    // Build concrete Actions
    const actionMap: ActionMap = {};
    for (const node of nodeById.values()) {
        if (node.type === 'extract') {
            const p = (node.params || {}) as ExtractPlanParams;
            const act = new ExtractAction();
            act.id = node.id;
            act.extractorId = p.extractorId;
            act.extractFrom = p.extractFrom as ExtractSource;
            act.extractTarget = p.extractTarget as ExtractTarget;
            act.extraData = p.extraData ? { ...p.extraData } : {};
            const normExt = normalizeExt(p.outputExtname);
            if (normExt) {
                act.outputExtname = normExt;
            }
            if (node.outputArtifact) {
                act.outputArtifact = { ...node.outputArtifact };
            }
            actionMap[act.id] = act;
        } else if (node.type === 'convert') {
            const p = (node.params || {}) as ConvertPlanParams;
            const act = new ConvertAction();
            act.id = node.id;
            act.profile = p.profile || DefaultProfile.profileName;
            act.profileExtraData = p.profileExtraData;
            if (p.forceFontName) {
                act.forceFontName = p.forceFontName;
            }
            act.inputBindings = {};
            for (const inp of node.inputs || []) {
                act.inputBindings[inp.role as ConvertInputRole] = inp.fromNodeId;
            }
            if (node.outputArtifact) {
                act.outputArtifact = { ...node.outputArtifact };
            }
            actionMap[act.id] = act;
        } else if (node.type === 'translate_subtitle') {
            const act = translationAction(node.id, translation.config, translation.model, translation.durationMs, translation.audio);
            act.inputBindings = Object.fromEntries(node.inputs.map(i => [i.role, i.fromNodeId]));
            actionMap[act.id] = act;
        } else if (node.type === 'validate') {
            const p = (node.params || {}) as ValidatePlanParams;
            const act = new ValidateAction();
            act.id = node.id;
            act.requireStreamable = translation ? true : p.requireStreamable ?? true;
            if (node.inputs?.length) {
                act.inputBindings = { video: node.inputs[0].fromNodeId };
            }
            if (node.outputArtifact) {
                act.outputArtifact = { ...node.outputArtifact };
            }
            actionMap[act.id] = act;
        }
    }

    // Wire symmetric upstreamActionIds & downstreamIds
    for (const node of nodeById.values()) {
        for (const inp of node.inputs || []) {
            const downAct = actionMap[node.id];
            const upAct = actionMap[inp.fromNodeId];
            downAct.upstreamActionIds.push(upAct.id);
            if (!upAct.downstreamIds.includes(downAct.id)) {
                upAct.downstreamIds.push(downAct.id);
            }
        }
    }
    if (translation) {
        const act = actionMap[translator.id] as TranslateSubtitleAction;
        act.downstreamIds = [validator.id];
        actionMap[validator.id].upstreamActionIds.push(act.id);
        actionMap[validator.id].outputArtifact = { kind: 'video', format: 'mp4', clientPlayable: true };
        for (const [role, spec] of translationInputs(translation)) {
            const extraction = actionMap[act.inputBindings[role]] as ExtractAction;
            extraction.extraData = spec.extraData;
            extraction.outputExtname = spec.outputExtname;
        }
        const { source } = translation;
        actionMap[act.inputBindings.subtitle].outputArtifact = {
            kind: 'subtitle', origin: 'source', clientPlayable: false, format: source.format, language: source.language
        };
    }

    // Enforce post-Validate downstream of every Convert node
    for (const node of nodeById.values()) {
        if (node.type !== 'convert') {
            continue;
        }
        const convAct = actionMap[node.id] as ConvertAction;
        const downstreamValidateIds = convAct.downstreamIds.filter(
            (dId) => actionMap[dId]?.type === ActionType.Validate
        );
        if (downstreamValidateIds.length > 1) {
            errors.push(`Convert node "${node.id}" cannot have multiple downstream validate nodes`);
            continue;
        }
        if (downstreamValidateIds.length === 0) {
            let autoId = `${node.id}_validate`;
            let suffix = 1;
            while (actionMap[autoId]) {
                autoId = `${node.id}_validate_${suffix++}`;
            }
            const valAct = new ValidateAction();
            valAct.id = autoId;
            valAct.requireStreamable = true;
            valAct.upstreamActionIds = [convAct.id];
            valAct.inputBindings = { video: convAct.id };
            valAct.downstreamIds = [];
            valAct.outputArtifact = {
                ...(convAct.outputArtifact || {}),
                kind: 'video',
                format: 'mp4',
                clientPlayable: true
            };
            convAct.outputArtifact = undefined;
            convAct.downstreamIds.push(valAct.id);
            actionMap[valAct.id] = valAct;
        } else {
            const valAct = actionMap[downstreamValidateIds[0]] as ValidateAction;
            valAct.outputArtifact = {
                ...(convAct.outputArtifact || {}),
                ...(valAct.outputArtifact || {}),
                kind: 'video',
                format: 'mp4',
                clientPlayable: true
            };
            convAct.outputArtifact = undefined;
        }
    }

    // Normalize standalone root Validate node outputArtifact
    for (const act of Object.values(actionMap)) {
        if (act.type === ActionType.Validate && act.upstreamActionIds.length === 0) {
            act.outputArtifact = {
                origin: 'source',
                ...(act.outputArtifact || {}),
                kind: 'video',
                format: 'mp4',
                clientPlayable: true
            };
        }
    }

    // Validate terminal nodes, non-terminal outputArtifacts, and output counts
    let videoOutputCount = 0;

    for (const act of Object.values(actionMap)) {
        const isTerminal = act.downstreamIds.length === 0;

        if (act.type === ActionType.Extract) {
            const extAct = act as ExtractAction;
            if (isTerminal) {
                if (extAct.extractTarget === ExtractTarget.KeepContainer) {
                    errors.push(
                        `Extract node "${act.id}" (KeepContainer) cannot be a standalone terminal output; ` +
                        `use a standalone "validate" node if the MP4 is already playable, or connect it to "convert"`
                    );
                    continue;
                }
                if (extAct.extractTarget === ExtractTarget.AudioStream || extAct.extractTarget === ExtractTarget.FontAttachments) {
                    errors.push(
                        `Extract node "${act.id}" (${extAct.extractTarget}) is unused and has no downstream "convert" consumer`
                    );
                    continue;
                }
                if (extAct.extractTarget === ExtractTarget.Subtitle) {
                    errors.push(
                        `Extract subtitle node "${act.id}" cannot be a standalone external output; ` +
                        `external subtitle output is reserved exclusively for AI-translated subtitles. ` +
                        `Connect "${act.id}" to a "convert" node (input role "subtitle") to burn the source subtitle into the MP4 video.`
                    );
                    continue;
                }
            } else if (extAct.outputArtifact) {
                if (extAct.outputArtifact.kind !== 'subtitle') {
                    errors.push(`Non-terminal Extract node "${act.id}" may only preserve kind="subtitle" outputArtifact`);
                    continue;
                }
                if (extAct.outputArtifact.origin === 'ai') {
                    errors.push(`Subtitle node "${act.id}" cannot set origin="ai" on an extract action`);
                    continue;
                }
                if (extAct.outputArtifact.clientPlayable === true) {
                    errors.push(
                        `Source subtitle outputArtifact on "${act.id}" cannot set clientPlayable=true; ` +
                        `external client-playable subtitles are reserved for AI-translated outputs`
                    );
                    continue;
                }
                const fmt = normalizeExt(extAct.outputArtifact.format || extAct.outputExtname);
                if (fmt && !ALL_SUBTITLE_FORMATS.has(fmt)) {
                    errors.push(`Subtitle outputArtifact on "${act.id}" has unsupported format "${fmt}"`);
                    continue;
                }
                extAct.outputArtifact = {
                    ...extAct.outputArtifact,
                    origin: 'source',
                    format: (fmt as OutputArtifactFormat) || extAct.outputArtifact.format,
                    clientPlayable: false
                };
            }
        }

        if (act.outputArtifact?.kind === 'video') {
            if (act.type !== ActionType.Validate || !isTerminal) {
                errors.push(`Video outputArtifact on "${act.id}" is only permitted on the terminal validate vertex`);
            } else {
                videoOutputCount++;
            }
        } else if (act.outputArtifact?.kind === 'subtitle') {
            if (act.outputArtifact.origin === 'ai' && (!act.outputArtifact.format || !CLIENT_SUBTITLE_FORMATS.has(act.outputArtifact.format))) {
                errors.push(`AI subtitle artifact on "${act.id}" must use "vtt" or "srt" format`);
            }
        }
    }

    if (videoOutputCount !== 1) {
        errors.push(`Plan must produce exactly 1 video output, but compiled ${videoOutputCount}`);
    }

    if (errors.length > 0) {
        return { valid: false, errors };
    }

    return { valid: true, actionMap, warnings };
}

function translationAction(id: string, config: AgentConfig, model: string, durationMs: number, audio?: ListeningTrack) {
    const act = new TranslateSubtitleAction();
    act.id = id;
    act.durationMs = durationMs;
    act.audioTrack = audio;
    act.outputArtifact = {
        kind: 'subtitle', origin: 'ai', clientPlayable: true,
        format: config.translationFormat || 'vtt', language: translationLanguage(config.targetSubtitleLanguage), model
    };
    return act;
}

function audioExtraction(track: ListeningTrack) {
    return {
        extractorId: 'Audio' as const, extractFrom: ExtractSource.VideoFile, extractTarget: ExtractTarget.AudioStream,
        outputExtname: 'mka', extraData: { ...indexSelector(track.index), alignStart: true }
    };
}

export function retranslationGraph(config: AgentConfig, model: string, durationMs: number, track: ListeningTrack): ActionMap {
    const audio = Object.assign(new ExtractAction(), audioExtraction(track), { id: 'audio' });
    const translate = translationAction('translate', config, model, durationMs, track);
    translate.inputBindings = { audio: audio.id };
    translate.upstreamActionIds = [audio.id];
    audio.downstreamIds = [translate.id];
    return { audio, translate };
}

export function translationInputs(plan: VerifiedTranslation): Map<PlannedNodeInput['role'], ExtractPlanParams> {
    const inputs = new Map<PlannedNodeInput['role'], ExtractPlanParams>([['subtitle', scriptExtraction(plan.source)]]);
    if (plan.reference) {
        inputs.set('referenceSubtitle', scriptExtraction(plan.reference));
    }
    if (plan.audio) {
        inputs.set('audio', audioExtraction(plan.audio));
    }
    return inputs;
}

function matchesSelectedInput(params: ExtractPlanParams, expected: ExtractPlanParams): boolean {
    if (!params || params.extractorId !== expected.extractorId || params.extractFrom !== expected.extractFrom ||
        params.extractTarget !== expected.extractTarget || (params.outputExtname && normalizeExt(params.outputExtname) !== expected.outputExtname)) {
        return false;
    }
    const data = params.extraData || {};
    return expected.extractFrom === 'VideoFile'
        ? data.propertyName === 'index' && data.propertyValueRegex === expected.extraData.propertyValueRegex &&
            (expected.extractorId !== 'Audio' || data.selectDefault === false)
        : data.subtitleFileIndex === expected.extraData.subtitleFileIndex && data.archiveEntry === expected.extraData.archiveEntry;
}

// The model can submit just the video branch. Media inspection owns all additional roots and output settings.
function completeTranslationGraph(nodes: PlannedNode[], plan: VerifiedTranslation): PlannedNode[] {
    const result = nodes.slice();
    const unique = (base: string) => {
        let id = base;
        let i = 1;
        while (result.some(n => n?.id === id)) {
            id = base + i++;
        }
        return id;
    };
    const validator = result.find(n => n?.type === 'validate');
    const convert = result.find(n => n?.type === 'convert');
    let video = convert || result.find(n => n?.type === 'extract' && (n.params as ExtractPlanParams)?.extractTarget === 'KeepContainer');
    if (!result.some(n => n?.type === 'translate_subtitle')) {
        if (validator && !validator.inputs?.length && !convert && !video) {
            video = {
                id: unique('video'), type: 'extract',
                params: { extractorId: 'File', extractFrom: 'VideoFile', extractTarget: 'KeepContainer' }
            };
            result.push(video);
            result[result.indexOf(validator)] = { ...validator, inputs: [{ role: 'video', fromNodeId: video.id }] };
        }
        const inputs: PlannedNodeInput[] = [];
        for (const [role, params] of translationInputs(plan)) {
            const id = unique(`translation_${role}`);
            result.push({ id, type: 'extract', params });
            inputs.push({ role, fromNodeId: id });
        }
        result.push({ id: unique('translate'), type: 'translate_subtitle', inputs });
    }
    if (!validator && video) {
        result.push({ id: unique('validate'), type: 'validate', inputs: [{ role: 'video', fromNodeId: video.id }] });
    }
    return result;
}
