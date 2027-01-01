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
import { execFile } from 'child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { Container } from 'inversify';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import { RemoteFile, TYPES } from '@irohalab/mira-shared';
import { ActionType } from '../domains/ActionType';
import { ConvertAction } from '../domains/ConvertAction';
import { JobMessage } from '../domains/JobMessage';
import { JobType } from '../domains/JobType';
import { TranslateSubtitleAction } from '../domains/TranslateSubtitleAction';
import { ValidateAction } from '../domains/ValidateAction';
import { ExtractorFactory, ExtractorInitiator } from '../processors/ExtractorFactory';
import { Extractor } from '../processors/extractors/Extractor';
import { BaseProfile } from '../processors/profiles/BaseProfile';
import { ProfileFactory, ProfileFactoryInitiator } from '../processors/profiles/ProfileFactory';
import { FakeConfigManager } from '../test-helpers/FakeConfigManager';
import { findTestFontFile } from '../test-helpers/helpers';
import { EXEC_MODE_META, JOB_EXECUTOR, TYPES_VM } from '../TYPES';
import { ConfigManager } from '../utils/ConfigManager';
import { ConfigManagerImpl } from '../utils/ConfigManagerImpl';
import { AgentPlanningError } from './AgentPlanningError';
import { AgentLogStreamEvent } from './ConversionPlanningAgent';
import { ConversionPlanningAgentImpl } from './ConversionPlanningAgentImpl';
import { LlmApiError } from './LlmApiError';
import { LlmChatWithToolsRequest, LlmClient, LlmTurnResult } from './LlmClient';
import { OpenAiCompatibleClient } from './OpenAiCompatibleClient';
import { compilePlanToActionMap, PlannedNode } from './PlanGraphCompiler';
import { inspectSubtitlePolicy, scriptExtraction, selectListeningTrack, VerifiedTranslation } from './translation/SubtitlePolicy';
import { probeMedia } from '../utils/VideoProber';

const exec = promisify(execFile);

let tempDir: string;
let tempFontsDir: string;
let testFontName: string;
let mkvWithChineseSub: string;
let playableMp4: string;
let mp4WithMovTextSub: string;

test.before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'mira-agent-spec-'));
    tempFontsDir = join(tempDir, 'fonts');
    await mkdir(tempFontsDir, { recursive: true });
    const testFont = await findTestFontFile();
    testFontName = testFont.name;
    await copyFile(testFont.path, join(tempFontsDir, 'TestFont.ttf'));
    mkvWithChineseSub = join(tempDir, 'episode01.mkv');
    playableMp4 = join(tempDir, 'already-playable.mp4');
    mp4WithMovTextSub = join(tempDir, 'softsub-chs.mp4');
    const subChtAss = join(tempDir, 'sub-cht.ass');
    const subChsAss = join(tempDir, 'sub-chs.ass');
    const subSrt = join(tempDir, 'sub-chs.srt');

    await writeFile(
        subChtAss,
        [
            '[Script Info]',
            'Title: Episode 01 TC',
            'ScriptType: v4.00+',
            '',
            '[V4+ Styles]',
            'Format: Name, Fontname, Fontsize, PrimaryColour, Bold, Italic, Alignment, MarginL, MarginR, MarginV, Encoding',
            'Style: Default,DFPKanTingLiu-W9,48,&H00FFFFFF,0,0,2,10,10,10,1',
            '',
            '[Events]',
            'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
            'Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,繁體中文字幕測試'
        ].join('\n'),
        'utf8'
    );
    await writeFile(
        subChsAss,
        [
            '[Script Info]',
            'Title: Episode 01 SC',
            'ScriptType: v4.00+',
            '',
            '[V4+ Styles]',
            'Format: Name, Fontname, Fontsize, PrimaryColour, Bold, Italic, Alignment, MarginL, MarginR, MarginV, Encoding',
            'Style: Default,DFPKanTingLiu-W9,48,&H00FFFFFF,0,0,2,10,10,10,1',
            '',
            '[Events]',
            'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
            'Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\fad(100,100)}你好世界\\N简体测试字幕'
        ].join('\n'),
        'utf8'
    );
    await writeFile(subSrt, '1\n00:00:00,000 --> 00:00:01,000\n简体中文字幕\n', 'utf8');

    await exec('ffmpeg', [
        '-v', 'error',
        '-f', 'lavfi', '-i', 'color=blue:s=320x180:r=10:d=1.5',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5',
        '-i', subChtAss,
        '-i', subChsAss,
        '-map', '0:v:0', '-map', '1:a:0', '-map', '2:s:0', '-map', '3:s:0',
        '-c:v', 'mpeg4',
        '-c:a', 'flac',
        '-c:s:0', 'ass', '-metadata:s:s:0', 'language=chi', '-metadata:s:s:0', 'title=Chinese Track 1',
        '-c:s:1', 'ass', '-metadata:s:s:1', 'language=chi', '-metadata:s:s:1', 'title=Chinese Track 2',
        mkvWithChineseSub
    ]);

    await exec('ffmpeg', [
        '-v', 'error',
        '-f', 'lavfi', '-i', 'color=green:s=320x180:r=10:d=1.2',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.2',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-movflags', '+faststart',
        playableMp4
    ]);

    await exec('ffmpeg', [
        '-v', 'error',
        '-f', 'lavfi', '-i', 'color=black:s=320x180:r=10:d=1.2',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.2',
        '-i', subSrt,
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-c:s', 'mov_text', '-metadata:s:s:0', 'language=zho',
        '-movflags', '+faststart',
        mp4WithMovTextSub
    ]);
});

test.after.always(async () => {
    if (tempDir) {
        await rm(tempDir, { recursive: true, force: true });
    }
});

test('PlanGraphCompiler compiles fan-in hardsub DAG, appends post-Validate, and rejects non-AI external subtitle outputs', (t) => {
    const validNodes: PlannedNode[] = [
        {
            id: 'v_ext',
            type: 'extract',
            params: { extractorId: 'File', extractFrom: 'VideoFile', extractTarget: 'KeepContainer' }
        },
        {
            id: 's_ext',
            type: 'extract',
            params: {
                extractorId: 'Subtitle',
                extractFrom: 'VideoFile',
                extractTarget: 'Subtitle',
                extraData: { propertyName: 'index', propertyValueRegex: '^3$' }
            }
        },
        {
            id: 'v_conv',
            type: 'convert',
            inputs: [
                { role: 'video', fromNodeId: 'v_ext' },
                { role: 'subtitle', fromNodeId: 's_ext' }
            ],
            params: { profile: 'default' }
        }
    ];

    const res = compilePlanToActionMap(validNodes);
    t.true(res.valid);
    if (!res.valid) {
        return;
    }

    const actionMap = res.actionMap!;
    t.truthy(actionMap.v_conv_validate, 'Compiler should append terminal ValidateAction downstream of Convert');
    t.deepEqual(actionMap.v_conv.downstreamIds, ['v_conv_validate']);
    t.deepEqual(actionMap.v_conv_validate.upstreamActionIds, ['v_conv']);
    t.deepEqual((actionMap.v_conv as ConvertAction).inputBindings, {
        video: 'v_ext',
        subtitle: 's_ext'
    });
    t.true((actionMap.v_conv_validate as ValidateAction).requireStreamable);
    t.is(actionMap.v_conv.outputArtifact, undefined);
    t.is(actionMap.s_ext.outputArtifact, undefined);
    t.deepEqual(actionMap.v_conv_validate.outputArtifact, {
        kind: 'video',
        format: 'mp4',
        clientPlayable: true
    });

    // Standalone validate defaults requireStreamable to true in Agent mode
    const standaloneVal = compilePlanToActionMap([{ id: 'v_val', type: 'validate' }]);
    t.true(standaloneVal.valid);
    t.true((standaloneVal.actionMap!.v_val as ValidateAction).requireStreamable);

    // Reject standalone external source subtitle extract (external subtitle output is reserved for AI translation)
    const badExternalSourceSub = compilePlanToActionMap([
        { id: 'v_val', type: 'validate' },
        {
            id: 's_vtt',
            type: 'extract',
            params: { extractorId: 'Subtitle', extractFrom: 'VideoFile', extractTarget: 'Subtitle', outputExtname: 'vtt' }
        }
    ]);
    t.false(badExternalSourceSub.valid);
    t.true((badExternalSourceSub.errors || []).some((e) => e.includes('reserved exclusively for AI-translated subtitles')));

    // Reject standalone KeepContainer extract without Convert or Validate
    const badKeepContainer = compilePlanToActionMap([
        { id: 'v_ext', type: 'extract', params: { extractorId: 'File', extractFrom: 'VideoFile', extractTarget: 'KeepContainer' } }
    ]);
    t.false(badKeepContainer.valid);

    // Reject container_only with upstream subtitle burn-in
    const badStreamCopySub = compilePlanToActionMap([
        { id: 'v_ext', type: 'extract', params: { extractorId: 'File', extractFrom: 'VideoFile', extractTarget: 'KeepContainer' } },
        { id: 's_ext', type: 'extract', params: { extractorId: 'Subtitle', extractFrom: 'VideoFile', extractTarget: 'Subtitle' } },
        {
            id: 'v_conv',
            type: 'convert',
            inputs: [
                { role: 'video', fromNodeId: 'v_ext' },
                { role: 'subtitle', fromNodeId: 's_ext' }
            ],
            params: { profile: 'container_only' }
        }
    ]);
    t.false(badStreamCopySub.valid);

    // No opt-in or verified source.
    const deferredPhase2 = compilePlanToActionMap([
        { id: 'v_val', type: 'validate' },
        { id: 'tr', type: 'translate_subtitle' }
    ]);
    t.false(deferredPhase2.valid);
});

test('OpenAiCompatibleClient handles tool-calling responses, retries 429, and fails fast on 401', async (t) => {
    const cfg = new FakeConfigManager();
    const client = new OpenAiCompatibleClient(cfg);

    let callCount = 0;
    client.fetchFn = (async () => {
        callCount++;
        if (callCount === 1) {
            return new Response('rate limited', { status: 429 });
        }
        return new Response(
            JSON.stringify({
                choices: [
                    {
                        finish_reason: 'tool_calls',
                        message: {
                            role: 'assistant',
                            content: null,
                            tool_calls: [
                                {
                                    id: 'tc_1',
                                    type: 'function',
                                    function: { name: 'inspect_job_media', arguments: '{}' }
                                }
                            ]
                        }
                    }
                ],
                usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
            }),
            { status: 200 }
        );
    }) as any;

    const turn = await client.chatWithTools({
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 'inspect_job_media', description: 'inspect', parameters: { type: 'object' } }]
    });
    t.is(callCount, 2);
    t.is(turn.toolCalls.length, 1);
    t.is(turn.toolCalls[0].name, 'inspect_job_media');

    // 401 fails immediately without retrying
    let authCalls = 0;
    client.fetchFn = (async () => {
        authCalls++;
        return new Response('unauthorized', { status: 401 });
    }) as any;
    const err = await t.throwsAsync(
        () => client.chatWithTools({ systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [] }),
        { instanceOf: LlmApiError }
    );
    t.is(authCalls, 1);
    t.false((err as LlmApiError).retryable);
});

test('OpenAiCompatibleClient supports GPT-6-Luna on Microsoft Foundry Responses API and DeepSeek on Chat Completions API', async (t) => {
    // 1) GPT-6-Luna on Azure OpenAI / Microsoft Foundry: auto-routes to /openai/v1/responses,
    //    omits temperature, requests encrypted reasoning, and replays reasoning + function_call + function_call_output
    const foundryCfg = new FakeConfigManager();
    foundryCfg.llmConfig = () => ({
        apiBaseUrl: 'https://mira-foundry.openai.azure.com/',
        apiKey: 'azure-secret-key',
        planningModel: 'gpt-6-luna',
        translationModel: 'gpt-6-luna',
        wireApi: 'auto',
        reasoningEffort: 'low',
        planningTimeoutMs: 5000,
        maxPlanningTurns: 6,
        maxDryRunFailures: 3,
        requestTimeoutMs: 5000,
        maxRetries: 0,
        agentExtraJobProcessMinutes: 15
    });
    const lunaClient = new OpenAiCompatibleClient(foundryCfg);
    const capturedRequests: { url: string; headers: Record<string, string>; body: any }[] = [];

    lunaClient.fetchFn = (async (url: string, init: RequestInit) => {
        const body = JSON.parse(init.body as string);
        capturedRequests.push({
            url,
            headers: init.headers as Record<string, string>,
            body
        });
        if (capturedRequests.length === 1) {
            return new Response(
                JSON.stringify({
                    id: 'resp_1',
                    status: 'completed',
                    output: [
                        {
                            id: 'rs_1',
                            type: 'reasoning',
                            summary: [],
                            encrypted_content: 'enc_blob_turn1'
                        },
                        {
                            id: 'fc_1',
                            type: 'function_call',
                            call_id: 'call_luna_1',
                            name: 'inspect_job_media',
                            arguments: '{}'
                        }
                    ],
                    usage: { input_tokens: 120, output_tokens: 45, total_tokens: 165 }
                }),
                { status: 200 }
            );
        }
        if (capturedRequests.length === 2) {
            return new Response(
                JSON.stringify({
                    id: 'resp_2',
                    status: 'completed',
                    output: [
                        {
                            id: 'msg_2',
                            type: 'message',
                            role: 'assistant',
                            content: [{ type: 'output_text', text: 'Plan verified.' }]
                        }
                    ],
                    usage: { input_tokens: 200, output_tokens: 20, total_tokens: 220 }
                }),
                { status: 200 }
            );
        }
        return new Response(
            JSON.stringify({
                id: 'resp_3',
                status: 'completed',
                output: [
                    {
                        id: 'msg_3',
                        type: 'message',
                        role: 'assistant',
                        content: [{ type: 'output_text', text: '{"translations":[{"cueId":1,"text":"你好"}]}' }]
                    }
                ]
            }),
            { status: 200 }
        );
    }) as any;

    const turn1 = await lunaClient.chatWithTools({
        systemPrompt: 'System instructions',
        messages: [{ role: 'user', content: 'Inspect media' }],
        tools: [{ name: 'inspect_job_media', description: 'inspect', parameters: { type: 'object', properties: {} } }],
        temperature: 0
    });

    t.is(capturedRequests[0].url, 'https://mira-foundry.openai.azure.com/openai/v1/responses');
    t.is(capturedRequests[0].headers['api-key'], 'azure-secret-key');
    t.is(capturedRequests[0].headers.Authorization, 'Bearer azure-secret-key');
    t.is(capturedRequests[0].body.model, 'gpt-6-luna');
    t.is(capturedRequests[0].body.instructions, 'System instructions');
    t.is(capturedRequests[0].body.store, false);
    t.is(capturedRequests[0].body.temperature, undefined, 'temperature must be omitted for GPT-6 reasoning');
    t.deepEqual(capturedRequests[0].body.reasoning, { effort: 'low' });
    t.deepEqual(capturedRequests[0].body.include, ['reasoning.encrypted_content']);
    t.deepEqual(capturedRequests[0].body.tools[0], {
        type: 'function',
        name: 'inspect_job_media',
        description: 'inspect',
        parameters: { type: 'object', properties: {} },
        strict: false
    });
    t.is(turn1.toolCalls.length, 1);
    t.is(turn1.toolCalls[0].id, 'call_luna_1');

    // Turn 2 replays encrypted reasoning + function_call + function_call_output
    const turn2 = await lunaClient.chatWithTools({
        systemPrompt: 'System instructions',
        messages: [
            { role: 'user', content: 'Inspect media' },
            {
                role: 'assistant',
                content: turn1.content,
                toolCalls: turn1.toolCalls,
                responsesOutputItems: turn1.responsesOutputItems
            },
            { role: 'tool', toolCallId: 'call_luna_1', name: 'inspect_job_media', content: '{"ok":true}' }
        ],
        tools: [{ name: 'inspect_job_media', description: 'inspect', parameters: { type: 'object', properties: {} } }]
    });
    t.is(turn2.content, 'Plan verified.');
    t.deepEqual(capturedRequests[1].body.input, [
        { role: 'user', content: 'Inspect media' },
        { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'enc_blob_turn1' },
        { type: 'function_call', id: 'fc_1', call_id: 'call_luna_1', name: 'inspect_job_media', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_luna_1', output: '{"ok":true}' }
    ]);

    // Structured output on GPT-6-Luna uses text.format json_schema
    const structured = await lunaClient.generateStructured<{ translations: { cueId: number; text: string }[] }>({
        systemPrompt: 'Translate cues',
        prompt: 'Cue 1: Hello',
        jsonSchema: { type: 'object', properties: { translations: { type: 'array' } } }
    });
    t.is(capturedRequests[2].body.text.format.type, 'json_schema');
    t.is(structured.translations[0].text, '你好');

    // 2) DeepSeek V4.1 Flash compatibility: auto-routes to /chat/completions, preserves reasoning_content across tool turns,
    //    and uses json_object mode for generateStructured
    const deepseekCfg = new FakeConfigManager();
    deepseekCfg.llmConfig = () => ({
        apiBaseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'ds-key',
        planningModel: 'DeepSeek-V4.1-Flash-1017',
        translationModel: 'DeepSeek-V4.1-Flash-1017',
        wireApi: 'auto',
        planningTimeoutMs: 5000,
        maxPlanningTurns: 6,
        maxDryRunFailures: 3,
        requestTimeoutMs: 5000,
        maxRetries: 0,
        agentExtraJobProcessMinutes: 15
    });
    const dsClient = new OpenAiCompatibleClient(deepseekCfg);
    const dsRequests: { url: string; headers: Record<string, string>; body: any }[] = [];

    dsClient.fetchFn = (async (url: string, init: RequestInit) => {
        dsRequests.push({
            url,
            headers: init.headers as Record<string, string>,
            body: JSON.parse(init.body as string)
        });
        if (dsRequests.length === 1) {
            return new Response(
                JSON.stringify({
                    choices: [{
                        finish_reason: 'tool_calls',
                        message: {
                            role: 'assistant',
                            content: null,
                            reasoning_content: 'Checking container streams first.',
                            tool_calls: [{
                                id: 'ds_call_1',
                                type: 'function',
                                function: { name: 'inspect_job_media', arguments: '{}' }
                            }]
                        }
                    }]
                }),
                { status: 200 }
            );
        }
        if (dsRequests.length === 2) {
            return new Response(
                JSON.stringify({
                    choices: [{
                        finish_reason: 'stop',
                        message: { role: 'assistant', content: 'Done.' }
                    }]
                }),
                { status: 200 }
            );
        }
        return new Response(
            JSON.stringify({
                choices: [{
                    finish_reason: 'stop',
                    message: { role: 'assistant', content: '{"ok":true}' }
                }]
            }),
            { status: 200 }
        );
    }) as any;

    const dsTurn1 = await dsClient.chatWithTools({
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'start' }],
        tools: [{ name: 'inspect_job_media', description: 'inspect', parameters: { type: 'object', properties: {} } }]
    });
    t.is(dsRequests[0].url, 'https://api.deepseek.com/v1/chat/completions');
    t.is(dsRequests[0].headers['api-key'], undefined, 'Azure api-key header should not be sent to non-Azure hosts');
    t.is(dsTurn1.reasoningContent, 'Checking container streams first.');

    await dsClient.chatWithTools({
        systemPrompt: 'sys',
        messages: [
            { role: 'user', content: 'start' },
            {
                role: 'assistant',
                content: dsTurn1.content,
                toolCalls: dsTurn1.toolCalls,
                reasoningContent: dsTurn1.reasoningContent
            },
            { role: 'tool', toolCallId: 'ds_call_1', content: '{"streams":[]}' }
        ],
        tools: [{ name: 'inspect_job_media', description: 'inspect', parameters: { type: 'object', properties: {} } }]
    });
    t.is(
        dsRequests[1].body.messages[2].reasoning_content,
        'Checking container streams first.',
        'DeepSeek thinking mode requires reasoning_content echoed on assistant tool turns'
    );

    const dsStructured = await dsClient.generateStructured<{ ok: boolean }>({
        systemPrompt: 'Return status',
        prompt: 'ping',
        jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } } }
    });
    t.deepEqual(dsRequests[2].body.response_format, { type: 'json_object' });
    t.true(dsStructured.ok);
});

function createAgentWithScriptedLlm(
    scriptedTurns: ((req: LlmChatWithToolsRequest, turnIdx: number) => LlmTurnResult)[],
    cfg = new FakeConfigManager()
): ConversionPlanningAgentImpl {
    const container = new Container();
    cfg.profilePath = tempDir;
    cfg.fontsDir = () => tempFontsDir;
    container.bind<ConfigManager>(TYPES.ConfigManager).toConstantValue(cfg);
    container.bind<ExtractorInitiator>(TYPES_VM.ExtractorFactory).toFactory<Extractor>(ExtractorFactory);
    container.bind<ProfileFactoryInitiator>(TYPES_VM.ProfileFactory).toFactory<BaseProfile>(ProfileFactory);

    let idx = 0;
    const fakeLlm: LlmClient = {
        chatWithTools: async (req) => {
            const handler = scriptedTurns[idx];
            if (!handler) {
                throw new Error(`Unexpected LLM turn ${idx + 1}`);
            }
            return handler(req, idx++);
        },
        generateStructured: async () => {
            throw new Error('Not used');
        }
    };
    container.bind<LlmClient>(TYPES_VM.LlmClient).toConstantValue(fakeLlm);
    container.bind<ConversionPlanningAgentImpl>(ConversionPlanningAgentImpl).toSelf();
    return container.get(ConversionPlanningAgentImpl);
}

test('Translation compiler owns artifacts and wait edge, refuses invalid joins or shared extractions', t => {
    const policy: VerifiedTranslation = {
        config: { allowAiTranslation: true }, model: 'translator', listenerConfigured: false, durationMs: 2000,
        source: { streamIndex: 4, language: 'en', format: 'ass' },
        reference: { streamIndex: 5, language: 'ja', format: 'srt' }
    };
    const nodes: PlannedNode[] = [
        { type: 'extract', id: 'v', params: { extractorId: 'File', extractFrom: 'VideoFile', extractTarget: 'KeepContainer' } },
        { type: 'convert', id: 'mp4', inputs: [{ role: 'video', fromNodeId: 'v' }], params: { profile: 'container_only' } },
        { type: 'extract', id: 's', params: scriptExtraction(policy.source) },
        { type: 'extract', id: 'r', params: scriptExtraction(policy.reference) },
        { type: 'translate_subtitle', id: 't', inputs: [
            { role: 'subtitle', fromNodeId: 's' }, { role: 'referenceSubtitle', fromNodeId: 'r' }
        ] }
    ];
    const map = compilePlanToActionMap(nodes, policy).actionMap;
    t.deepEqual(map.validate.upstreamActionIds, ['mp4', 't']);
    t.deepEqual((map.validate as ValidateAction).inputBindings, { video: 'mp4' });
    t.deepEqual(map.t.downstreamIds, ['validate']);
    t.deepEqual(map.mp4.downstreamIds, ['validate']);
    t.deepEqual(map.t.outputArtifact, { kind: 'subtitle', origin: 'ai', format: 'vtt', language: 'zh-Hans', model: 'translator', clientPlayable: true });
    t.deepEqual(map.s.outputArtifact, { kind: 'subtitle', origin: 'source', format: 'ass', language: 'en', clientPlayable: false });
    t.is(map.r.outputArtifact, undefined);
    t.is(Object.values(map).filter(a => a.outputArtifact).length, 3);
    t.false(compilePlanToActionMap(nodes).valid);
    t.false(compilePlanToActionMap(nodes, { ...policy, listenerConfigured: true }).valid);
    t.false(compilePlanToActionMap(nodes, { ...policy, config: { allowAiTranslation: false } }).valid);
    t.false(compilePlanToActionMap([...nodes, { type: 'validate', id: 'bad', inputs: [
        { role: 'video', fromNodeId: 'mp4' }, { role: 'video', fromNodeId: 'v' }
    ] }], policy).valid);
    for (const id of ['s', 't']) {
        const copy = structuredClone(nodes);
        copy[1].inputs.push({ role: 'subtitle', fromNodeId: id });
        t.false(compilePlanToActionMap(copy, policy).valid);
    }
    nodes[4].inputs[1].fromNodeId = 's';
    t.false(compilePlanToActionMap(nodes, policy).valid);
});

test.serial('A planner-only deployment supplies the translation model unless explicitly overridden', async t => {
    const path = join(tempDir, 'empty-config.json');
    await writeFile(path, '{}');
    const env = process.env;
    try {
        process.env = { ...env, APPCONFIG: path, ORMCONFIG: path, LLM_PLANNING_MODEL: 'custom-luna', LLM_TRANSLATION_MODEL: '' };
        const config = new ConfigManagerImpl();
        t.is(config.llmConfig().translationModel, 'custom-luna');
        process.env.LLM_TRANSLATION_MODEL = 'separate-translator';
        t.is(config.llmConfig().translationModel, 'custom-luna');
        t.is(new ConfigManagerImpl().llmConfig().translationModel, 'separate-translator');
    } finally {
        process.env = env;
    }
});

test.serial('Only normal executors validate resolved agent endpoints and listener settings at startup', async t => {
    const path = join(tempDir, 'executor-config.json');
    await writeFile(path, JSON.stringify({
        BangumiProviderAPIBaseUrl: 'http://provider.example/api',
        llm: { apiBaseUrl: 'https://text.example/v1?api-version=1' }
    }));
    const env = process.env;
    const start = (overrides: NodeJS.ProcessEnv) => {
        process.env = { APPCONFIG: path, ORMCONFIG: path, START_AS: JOB_EXECUTOR, ...overrides };
        return new ConfigManagerImpl();
    };
    try {
        const config = start({ LLM_LISTENER_MODEL: 'listen', LLM_LISTENER_API_BASE_URL: 'http://localhost:8000/v1' });
        t.is(config.bangumiProviderApiBaseUrl(), 'http://provider.example/api');
        t.is(config.llmConfig().requestTimeoutMs, 60000);
        const override = start({ MIRA_BANGUMI_PROVIDER_API_BASE_URL: 'https://provider.example/other' });
        t.is(override.bangumiProviderApiBaseUrl(), 'https://provider.example/other');
        t.is(config.bangumiProviderApiBaseUrl(), 'http://provider.example/api');

        const invalid = { MIRA_BANGUMI_PROVIDER_API_BASE_URL: 'https://provider.example/api?token=private' };
        const error = t.throws(() => start(invalid), { message: /BangumiProviderAPIBaseUrl/ });
        t.notRegex(error.message, /private/);
        t.throws(() => start({ LLM_API_BASE_URL: 'not a URL' }), { message: /LLM_API_BASE_URL/ });
        t.throws(() => start({ LLM_LISTENER_API_KEY: 'private' }), { message: /LLM_LISTENER_MODEL/ });
        t.throws(() => start({ LLM_LISTENER_MODEL: 'listen', LLM_API_BASE_URL: 'http://remote.example' }), { message: /HTTPS/ });
        const embedded = t.throws(() => start({
            LLM_LISTENER_MODEL: 'listen', LLM_LISTENER_API_BASE_URL: 'https://user:private@listener.example'
        }), { message: /LLM_LISTENER_API_BASE_URL/ });
        t.notRegex(embedded.message, /private/);
        t.notThrows(() => start({ ...invalid, EXEC_MODE: EXEC_MODE_META }));
        t.notThrows(() => start({ ...invalid, START_AS: 'JOB_SCHEDULER' }));
        t.notThrows(() => start({ ...invalid, START_AS: 'API_SERVER' }));
    } finally {
        process.env = env;
    }
});

test('S3 translation reports the private archive setting during inspection without leaking plan data', async t => {
    const path = join(tempDir, 'archive-test.en.srt');
    await writeFile(path, '1\n00:00:00,100 --> 00:00:00,900\nHello there!\n');
    const cfg = new FakeConfigManager();
    cfg.storageType = () => 'S3';
    cfg.s3publicConfig = () => ({ videoBucket: 'public-videos', imageBucket: 'public-images' });
    const jobMessage = Object.assign(new JobMessage(), {
        useAgent: true, jobType: JobType.NORMAL_JOB, videoFile: { filename: 'private-video.mp4' },
        agentConfig: { allowAiTranslation: true, requirement: 'private instruction' }
    });
    const events: AgentLogStreamEvent[] = [];
    const input = {
        jobMessage, videoLocalPath: playableMp4, otherLocalPaths: [{ filename: 'archive-test.en.srt', localPath: path }],
        onStreamEvent: (event: AgentLogStreamEvent) => { events.push(event); }
    };
    const plan = () => createAgentWithScriptedLlm([
        () => ({ content: 'Inspecting private-video.mp4', toolCalls: [{ id: 'inspect', name: 'inspect_job_media', arguments: {} }] }),
        () => ({ content: null, toolCalls: [{ id: 'compile', name: 'compile_and_dry_run_plan',
            arguments: { nodes: [{ id: 'finish', type: 'validate' }] } }] }),
        () => ({ content: 'Verified', toolCalls: [] })
    ], cfg).plan(input);

    const error = await t.throwsAsync(plan, { instanceOf: AgentPlanningError, message: /MIRA_SUBTITLE_ARCHIVE_BUCKET/ });
    t.like(error, { code: 'TRANSLATION_CONFIG_ERROR' });
    const tool = events.find(event => event.type === 'tool_result');
    t.is(tool?.toolName, 'inspect_job_media');
    t.regex(tool?.error, /MIRA_SUBTITLE_ARCHIVE_BUCKET/);
    t.like(events.at(-1), { type: 'finish', status: 'aborted', abortCode: 'TRANSLATION_CONFIG_ERROR', errorMessage: tool.error });
    t.like(events[1], { type: 'assistant_turn', assistantContent: 'Inspecting [redacted]' });
    t.notRegex(JSON.stringify(events), /private-video|private instruction|public-videos|Hello there/);

    cfg.subtitleArchiveBucket = () => 'private-scripts';
    events.length = 0;
    const result = await plan();
    t.is(result.actionMap.translate.outputArtifact.model, cfg.llmConfig().translationModel);
    t.is((result.actionMap.translate as TranslateSubtitleAction).inputBindings.audio, undefined);
    const turns = events.filter(event => event.type === 'assistant_turn');
    const results = events.filter(event => event.type === 'tool_result');
    t.like(results[0].output, {
        videoFile: { filename: '[redacted]', videoStreamCount: 1, audioStreamCount: 1 },
        subtitlePolicy: { kind: 'translate', source: { language: 'en' } }
    });
    t.deepEqual(turns[1].toolCalls[0].arguments, { nodes: [{ id: 'finish', type: 'validate' }] });
    const actionIds = results[1].output.actionIds;
    t.true(Array.isArray(actionIds) && actionIds.includes('translate'));
    t.deepEqual(result.trace.turns[0].toolCalls[0].output, results[0].output);
    t.deepEqual(result.trace.turns[1].toolCalls[0].arguments, turns[1].toolCalls[0].arguments);
    t.notRegex(JSON.stringify([events, result.trace]), /private-video|archive-test|private instruction|Hello there/);
});

test('Native playback needs no S3 archive and model-supplied abort details stay private', async t => {
    const cfg = new FakeConfigManager();
    cfg.storageType = () => 'S3';
    const jobMessage = Object.assign(new JobMessage(), {
        useAgent: true, jobType: JobType.NORMAL_JOB, videoFile: { filename: 'native.mp4' },
        agentConfig: { allowAiTranslation: true }
    });
    const agent = createAgentWithScriptedLlm([
        () => ({ content: null, toolCalls: [{ id: 'inspect', name: 'inspect_job_media', arguments: {} }] }),
        req => {
            t.is(JSON.parse(req.messages.at(-1).content).subtitlePolicy.kind, 'native');
            return { content: null, toolCalls: [{ id: 'abort', name: 'abort_planning', arguments: {
                code: 'UNSUPPORTED_MEDIA_CAPABILITY', reason: 'private reason', evidence: 'private evidence'
            } }] };
        }
    ], cfg);
    const events: AgentLogStreamEvent[] = [];
    const error = await t.throwsAsync(() => agent.plan({
        jobMessage, videoLocalPath: mp4WithMovTextSub, otherLocalPaths: [], onStreamEvent: event => { events.push(event); }
    }), { instanceOf: AgentPlanningError });
    t.like(error, { code: 'UNSUPPORTED_MEDIA_CAPABILITY' });
    t.like(events[2], { type: 'tool_result', output: { subtitlePolicy: { kind: 'native' } } });
    const abort = events.filter(event => event.type === 'assistant_turn').at(-1);
    t.is(abort.toolCalls[0].arguments.code, 'UNSUPPORTED_MEDIA_CAPABILITY');
    t.notRegex(JSON.stringify([events, error]), /private reason|private evidence|native\.mp4/);
});

test('Agent selects actual full English text, dry-runs a passthrough join and adds dedicated audio only for a listener', async t => {
    const path = join(tempDir, 'episode.04.zh.srt');
    await writeFile(path, '7\n00:00:00,100 --> 00:00:00,900\nHello there!\n');
    const job = Object.assign(new JobMessage(), {
        useAgent: true, jobType: JobType.NORMAL_JOB, fileMapping: { episodeNo: '4' },
        agentConfig: { allowAiTranslation: true, subtitleRequired: true, translationFormat: 'srt', translationPrompt: 'private note' },
        videoFile: { filename: 'episode.04.mp4' }
    });
    const input = { jobMessage: job, videoLocalPath: playableMp4, otherLocalPaths: [{ filename: 'episode.04.zh.srt', localPath: path }] };
    for (const listener of [undefined, 'listener']) {
        const cfg = new FakeConfigManager();
        cfg.llmConfig = () => ({ ...new FakeConfigManager().llmConfig(), listenerModel: listener });
        const agent = createAgentWithScriptedLlm([
            req => {
                t.false(JSON.stringify(req).includes('private note'));
                return { content: null, toolCalls: [{ id: 'inspect', name: 'inspect_job_media', arguments: {} }] };
            },
            req => {
                const policy = JSON.parse(req.messages.at(-1).content).subtitlePolicy;
                t.is(policy.source.language, 'en');
                t.true(JSON.stringify(req.tools).includes('translate_subtitle'));
                if (listener) {
                    return { content: null, toolCalls: [{ id: 'compile', name: 'compile_and_dry_run_plan',
                        arguments: { nodes: [
                            { type: 'extract', id: 'video', params: { extractorId: 'File', extractFrom: 'VideoFile', extractTarget: 'KeepContainer' } },
                            { type: 'extract', id: 's', params: policy.inputs.subtitle },
                            { type: 'extract', id: 'translation_audio', params: policy.inputs.audio },
                            { type: 'translate_subtitle', id: 'translate', inputs: [
                                { role: 'subtitle', fromNodeId: 's' }, { role: 'audio', fromNodeId: 'translation_audio' }
                            ] },
                            { type: 'validate', id: 'finish', inputs: [{ role: 'video', fromNodeId: 'video' }] }
                        ] } }] };
                }
                return { content: null, toolCalls: [{ id: 'compile', name: 'compile_and_dry_run_plan',
                    arguments: { nodes: [{ id: 'finish', type: 'validate' }] } }] };
            },
            req => {
                t.true(JSON.parse(req.messages.at(-1).content).valid);
                return { content: 'Verified', toolCalls: [] };
            }
        ], cfg);
        const { actionMap } = await agent.plan(input);
        t.deepEqual(actionMap.finish.upstreamActionIds, ['video', 'translate']);
        const action = actionMap.translate as TranslateSubtitleAction;
        t.is(action.outputArtifact.format, 'srt');
        t.is(Boolean(action.inputBindings.audio), !!listener);
        if (listener) {
            t.is(action.audioTrack.index, 1);
            t.is(actionMap.translation_audio.outputArtifact, undefined);
            t.deepEqual(actionMap.translation_audio.downstreamIds, ['translate']);
        }
        t.true(Object.values(actionMap).every(a => a.downstreamIds.length <= 1));
    }
    const probe = await probeMedia(mp4WithMovTextSub);
    const check = () => inspectSubtitlePolicy(input, probe, new FakeConfigManager().llmConfig(), new AbortController().signal);
    input.videoLocalPath = mp4WithMovTextSub;
    t.is((await check()).kind, 'native');
    job.agentConfig.translationPrompt = 'Always use AI translation';
    t.is((await check()).kind, 'native');
    job.agentConfig.requirement = 'Always use AI translation, even with native subtitles.';
    t.is((await check()).kind, 'translate');
    job.agentConfig.allowAiTranslation = false;
    t.is((await check()).kind, 'native');
    probe.streams = probe.streams.filter(s => s.codec_type !== 'subtitle');
    await t.throwsAsync(check, { message: /MISSING_REQUIRED_STREAM/ });
    job.agentConfig.allowAiTranslation = true;
    job.agentConfig.requirement = '';
    input.otherLocalPaths[0].filename = 'episode.05.en.srt';
    await t.throwsAsync(check, { message: /MISSING_REQUIRED_STREAM/ });
    input.otherLocalPaths[0].filename = 'episode.04.signs.srt';
    await t.throwsAsync(check, { message: /MISSING_REQUIRED_STREAM/ });
    probe.streams.push({ codec_type: 'subtitle', index: 6, codec_name: 'hdmv_pgs_subtitle', tags: { language: 'chi' } });
    t.is((await check()).kind, 'native');
    probe.streams = probe.streams.filter(s => s.codec_type !== 'audio');
    await t.throwsAsync(check, { message: /MISSING_REQUIRED_STREAM/ });
});

test('Chinese and Japanese bilingual dialogue takes precedence over translating a full English track', async t => {
    const bilingual = join(tempDir, 'episode.04.简日.srt');
    const english = join(tempDir, 'episode.04.english.srt');
    const timing = '1\n00:00:00,100 --> 00:00:00,900\n';
    await writeFile(english, timing + 'Let us go!');
    await writeFile(bilingual, timing + '我们走吧！\n行きましょう！');
    const jobMessage = Object.assign(new JobMessage(), {
        useAgent: true, jobType: JobType.NORMAL_JOB, agentConfig: { allowAiTranslation: true },
        videoFile: { filename: 'episode.04.mp4' }
    });
    const policy = await inspectSubtitlePolicy({
        jobMessage, videoLocalPath: playableMp4,
        otherLocalPaths: [
            { filename: 'episode.04.english.srt', localPath: english },
            { filename: 'episode.04.简日.srt', localPath: bilingual }
        ]
    }, await probeMedia(playableMp4), new FakeConfigManager().llmConfig(), new AbortController().signal);
    t.is(policy.kind, 'native');
    if (policy.kind === 'native') {
        t.is(policy.track.language, 'zh-Hans');
    }
});

test('English mov_text with a misleading Chinese tag requires a clean remux; no unredacted subtitle or prompt enters progress', async t => {
    const videoLocalPath = join(tempDir, 'english.mp4');
    const path = join(tempDir, 'english.srt');
    await writeFile(path, '1\n00:00:00,100 --> 00:00:00,600\nHello there!\n\n2\n00:00:00,600 --> 00:00:01,000\nI\n');
    await exec('ffmpeg', ['-v', 'error', '-i', playableMp4, '-i', path, '-c:v', 'copy', '-c:a', 'copy',
        '-c:s', 'mov_text', '-metadata:s:s:0', 'language=zho', '-movflags', '+faststart', videoLocalPath]);
    const jobMessage = Object.assign(new JobMessage(), {
        useAgent: true, jobType: JobType.NORMAL_JOB, videoFile: { filename: 'english.mp4' },
        agentConfig: { allowAiTranslation: true, requirement: 'private planning note' }
    });
    const events: AgentLogStreamEvent[] = [];
    const agent = createAgentWithScriptedLlm([
        () => ({ content: null, toolCalls: [
            { id: 'sample', name: 'sample_subtitle', arguments: { source: 'embedded', streamIndex: 2 } },
            { id: 'bad', name: 'compile_and_dry_run_plan', arguments: { nodes: [{ id: 'invalid', type: 'validate' }] } }
        ] }),
        req => {
            t.deepEqual(JSON.parse(req.messages.at(-2).content).sampleCues, ['Hello there!', 'I']);
            t.false(JSON.parse(req.messages.at(-1).content).valid);
            return { content: 'Remuxing after the sample: Hello there!', reasoningContent: 'hidden reasoning',
                toolCalls: [{ id: 'remux', name: 'compile_and_dry_run_plan', arguments: { nodes: [
                { id: 'v', type: 'extract', params: { extractorId: 'File', extractFrom: 'VideoFile', extractTarget: 'KeepContainer' } },
                { id: 'c', type: 'convert', inputs: [{ role: 'video', fromNodeId: 'v' }], params: { profile: 'container_only' } }
            ] } }] };
        },
        req => {
            t.true(JSON.parse(req.messages.at(-1).content).valid);
            t.is(req.messages.at(-2).content, 'Remuxing after the sample: Hello there!');
            return { content: 'Verified the remux. Rule: private planning note', toolCalls: [] };
        }
    ]);
    const result = await agent.plan({ jobMessage, videoLocalPath, otherLocalPaths: [], onStreamEvent: event => { events.push(event); } });
    t.deepEqual(result.actionMap.validate.upstreamActionIds, ['c', 'translate']);
    t.is(result.actionMap.translation_subtitle.outputArtifact.language, 'en');
    t.is(result.actionMap.translation_subtitle.outputArtifact.format, 'srt');
    const turns = events.filter(event => event.type === 'assistant_turn');
    const results = events.filter(event => event.type === 'tool_result');
    t.deepEqual(turns[0].toolCalls[0].arguments, { source: 'embedded', streamIndex: 2 });
    t.like(results[0].output, { streamIndex: 2, detectedFormat: 'srt', sampleCues: '[redacted]' });
    t.like(results[1].output, { valid: false, stage: 'dry_run', attempt: 1 });
    t.true(Array.isArray(results[1].output.errors) && results[1].output.errors.length > 0);
    t.is(turns[1].toolCalls[0].arguments.nodes[1].params.profile, 'container_only');
    t.deepEqual(turns.map(turn => turn.assistantContent), [
        null, 'Remuxing after the sample: [redacted]', 'Verified the remux. Rule: [redacted]'
    ]);
    t.is(result.summary, turns[2].assistantContent);
    t.is(result.trace.summary, result.summary);
    t.like(events.at(-1), { type: 'finish', summary: result.summary });
    t.notRegex(JSON.stringify([events, result.trace]), /Hello there|private planning note|hidden reasoning/);
});

test('Listener avoids commentary and keeps the original stream time origin independently of playback', t => {
    const probe: any = { format: { start_time: '2.5' }, streams: [
        { codec_type: 'audio', index: 1, tags: { language: 'eng' }, disposition: { default: 1 } },
        { codec_type: 'audio', index: 2, tags: { language: 'jpn', title: 'Commentary' } },
        { codec_type: 'audio', index: 4, start_time: '3.125', tags: { language: 'jpn' } }
    ] };
    t.deepEqual(selectListeningTrack(probe), { index: 4, language: 'ja', offsetMs: 625, dub: false });
    probe.streams.pop();
    t.true(selectListeningTrack(probe).dub);
});

test('ConversionPlanningAgent inspects media, samples ambiguous ASS tracks to prefer Simplified Chinese, self-corrects a bad plan, and verifies 5s FFmpeg hardsub dry-run', async (t) => {
    let inspectOutput: any;
    let sampleChtOutput: any;
    let sampleChsOutput: any;
    let fontsOutput: any;
    let firstDryRunOutput: any;
    let secondDryRunOutput: any;

    const agent = createAgentWithScriptedLlm([
        // Turn 1: inspect media + list installed fonts
        () => ({
            content: null,
            toolCalls: [
                { id: 'c1', name: 'inspect_job_media', arguments: {} },
                { id: 'c2', name: 'list_installed_fonts', arguments: {} }
            ]
        }),
        // Turn 2: sample both ambiguous "chi" ASS tracks (#2 CHT vs #3 CHS) and try an invalid container_only plan
        (req) => {
            inspectOutput = JSON.parse(req.messages.find((m) => m.toolCallId === 'c1')!.content!);
            fontsOutput = JSON.parse(req.messages.find((m) => m.toolCallId === 'c2')!.content!);
            return {
                content: null,
                toolCalls: [
                    { id: 'c3', name: 'sample_subtitle', arguments: { source: 'embedded', streamIndex: 2 } },
                    { id: 'c3b', name: 'sample_subtitle', arguments: { source: 'embedded', streamIndex: 3 } },
                    {
                        id: 'c4',
                        name: 'compile_and_dry_run_plan',
                        arguments: {
                            nodes: [
                                { id: 'v_ext', type: 'extract', params: { extractorId: 'File', extractFrom: 'VideoFile', extractTarget: 'KeepContainer' } },
                                { id: 'v_conv', type: 'convert', inputs: [{ role: 'video', fromNodeId: 'v_ext' }], params: { profile: 'container_only' } }
                            ]
                        }
                    }
                ]
            };
        },
        // Turn 3: observe dry-run failure + sample cues, then burn Simplified Chinese track #3 into video via default Convert
        (req) => {
            sampleChtOutput = JSON.parse(req.messages.find((m) => m.toolCallId === 'c3')!.content!);
            sampleChsOutput = JSON.parse(req.messages.find((m) => m.toolCallId === 'c3b')!.content!);
            firstDryRunOutput = JSON.parse(req.messages.find((m) => m.toolCallId === 'c4')!.content!);
            return {
                content: null,
                toolCalls: [
                    {
                        id: 'c5',
                        name: 'compile_and_dry_run_plan',
                        arguments: {
                            nodes: [
                                { id: 'v_ext', type: 'extract', params: { extractorId: 'File', extractFrom: 'VideoFile', extractTarget: 'KeepContainer' } },
                                {
                                    id: 's_chs',
                                    type: 'extract',
                                    params: {
                                        extractorId: 'Subtitle',
                                        extractFrom: 'VideoFile',
                                        extractTarget: 'Subtitle',
                                        extraData: { propertyName: 'index', propertyValueRegex: '^3$' }
                                    }
                                },
                                {
                                    id: 'v_conv',
                                    type: 'convert',
                                    inputs: [
                                        { role: 'video', fromNodeId: 'v_ext' },
                                        { role: 'subtitle', fromNodeId: 's_chs' }
                                    ],
                                    params: { profile: 'default' }
                                }
                            ]
                        }
                    }
                ]
            };
        },
        // Turn 4: conclude after valid=true
        (req) => {
            secondDryRunOutput = JSON.parse(req.messages.find((m) => m.toolCallId === 'c5')!.content!);
            return {
                content: 'Verified default H.264/AAC encode burning Simplified Chinese ASS stream #3.',
                toolCalls: []
            };
        }
    ]);

    const jobMsg = new JobMessage();
    jobMsg.id = 'msg-1';
    jobMsg.jobId = 'job-1';
    jobMsg.useAgent = true;
    jobMsg.agentConfig = {};
    jobMsg.videoFile = Object.assign(new RemoteFile(), { filename: 'episode01.mkv' });

    const result = await agent.plan({
        jobMessage: jobMsg,
        videoLocalPath: mkvWithChineseSub,
        otherLocalPaths: []
    });

    t.true(inspectOutput.videoFile.probeOk);
    t.is(inspectOutput.videoFile.subtitleStreamCount, 2);
    t.true(fontsOutput.fonts.includes(testFontName));
    t.true(sampleChtOutput.sampleCues.some((c: string) => c.includes('繁體中文')));
    t.true(sampleChtOutput.scriptStats.traditionalHintChars > sampleChtOutput.scriptStats.simplifiedHintChars);
    t.is(sampleChsOutput.detectedFormat, 'ass');
    t.deepEqual(sampleChsOutput.referencedFonts, ['DFPKanTingLiu-W9']);
    t.true(sampleChsOutput.sampleCues.some((c: string) => c.includes('简体测试字幕')));
    t.true(sampleChsOutput.scriptStats.simplifiedHintChars > sampleChsOutput.scriptStats.traditionalHintChars);

    t.false(firstDryRunOutput.valid, 'container_only on mpeg4+flac must fail dry-run');
    t.true(secondDryRunOutput.valid, 'corrected default + burned-in CHS ASS plan must pass dry-run');

    t.is(result.turnsUsed, 4);
    t.truthy(result.actionMap.s_chs);
    t.truthy(result.actionMap.v_conv);
    t.truthy(result.actionMap.v_conv_validate);
    t.deepEqual((result.actionMap.v_conv as ConvertAction).inputBindings, {
        video: 'v_ext',
        subtitle: 's_chs'
    });
    t.is(result.trace?.status, 'succeeded');
    t.is(result.trace?.turns.length, 4);
    t.is(result.trace?.turns[0].toolCalls.length, 2);
    t.is(result.trace?.turns[0].toolCalls[0].toolName, 'inspect_job_media');
    t.truthy(result.trace?.turns[0].toolCalls[0].output);
});

test('OpenAiCompatibleClient preserves full >500-char content_filter error bodies and Agent passes exact filenames', async (t) => {
    let seenFirstPrompt = '';
    const agent = createAgentWithScriptedLlm([
        (req) => {
            seenFirstPrompt = req.messages[0].content || '';
            return {
                content: null,
                toolCalls: [{ id: 's1', name: 'compile_and_dry_run_plan', arguments: { nodes: [{ id: 'v_val', type: 'validate' }] } }]
            };
        },
        () => ({ content: 'Validated.', toolCalls: [] })
    ]);

    const lhMsg = new JobMessage();
    lhMsg.id = 'msg-lh';
    lhMsg.jobId = 'job-lh';
    lhMsg.useAgent = true;
    lhMsg.videoFile = Object.assign(new RemoteFile(), {
        filename: '[LoliHouse] Show - 08 [WebRip 1080p][JPSC].mp4'
    });
    await agent.plan({
        jobMessage: lhMsg,
        videoLocalPath: playableMp4,
        otherLocalPaths: [{ filename: '[LoliHouse] Show - 08.sc.ass', localPath: playableMp4 }]
    });

    t.true(seenFirstPrompt.includes('[LoliHouse] Show - 08 [WebRip 1080p][JPSC].mp4'));
    t.true(seenFirstPrompt.includes('[LoliHouse] Show - 08.sc.ass'));

    // Verify >500-char Azure content_filter JSON is preserved untruncated
    const cfg = new FakeConfigManager();
    cfg.llmConfig = () => ({
        ...new FakeConfigManager().llmConfig(),
        maxRetries: 0
    });
    const client = new OpenAiCompatibleClient(cfg);
    const longFilterBody = JSON.stringify({
        error: {
            message: 'The response was filtered due to the prompt triggering Azure OpenAI content management policy. '.repeat(6),
            type: 'invalid_request_error',
            param: 'prompt',
            code: 'content_filter',
            content_filters: [{ blocked: true, source_type: 'prompt', content_filter_results: { sexual: { filtered: true, severity: 'medium' } } }]
        }
    }, null, 2);
    t.true(longFilterBody.length > 700);
    client.fetchFn = (async () => new Response(longFilterBody, { status: 400 })) as any;

    const apiErr = await t.throwsAsync(
        () => client.chatWithTools({ systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi' }], tools: [] }),
        { instanceOf: LlmApiError }
    );
    t.true(apiErr!.message.includes('"severity": "medium"'), 'Full content_filter_results details should not be truncated at 500 chars');
});

test('ConversionPlanningAgent burns embedded MP4 mov_text subtitle, supports 0-sub MP4 passthrough Validate, and enforces abort_planning & 3-strike cap', async (t) => {
    // 0) Softsub MP4 with embedded mov_text Chinese subtitle -> extract .srt + video_only burn-in
    let mp4Inspect: any;
    const movTextAgent = createAgentWithScriptedLlm([
        () => ({
            content: null,
            toolCalls: [{ id: 'm1', name: 'inspect_job_media', arguments: {} }]
        }),
        (req) => {
            mp4Inspect = JSON.parse(req.messages.find((m) => m.toolCallId === 'm1')!.content!);
            return {
                content: null,
                toolCalls: [{
                    id: 'm2',
                    name: 'compile_and_dry_run_plan',
                    arguments: {
                        nodes: [
                            { id: 'v_ext', type: 'extract', params: { extractorId: 'File', extractFrom: 'VideoFile', extractTarget: 'KeepContainer' } },
                            {
                                id: 's_ext',
                                type: 'extract',
                                params: {
                                    extractorId: 'Subtitle',
                                    extractFrom: 'VideoFile',
                                    extractTarget: 'Subtitle',
                                    outputExtname: 'srt',
                                    extraData: { propertyName: 'index', propertyValueRegex: '^2$' }
                                }
                            },
                            {
                                id: 'v_conv',
                                type: 'convert',
                                inputs: [
                                    { role: 'video', fromNodeId: 'v_ext' },
                                    { role: 'subtitle', fromNodeId: 's_ext' }
                                ],
                                params: { profile: 'video_only' }
                            }
                        ]
                    }
                }]
            };
        },
        () => ({ content: 'Burned embedded mov_text subtitle into MP4.', toolCalls: [] })
    ]);
    const movTextMsg = new JobMessage();
    movTextMsg.id = 'msg-movtext';
    movTextMsg.jobId = 'job-movtext';
    movTextMsg.useAgent = true;
    movTextMsg.videoFile = Object.assign(new RemoteFile(), { filename: 'softsub-chs.mp4' });
    const movTextPlan = await movTextAgent.plan({
        jobMessage: movTextMsg,
        videoLocalPath: mp4WithMovTextSub,
        otherLocalPaths: []
    });
    t.is(mp4Inspect.videoFile.subtitleStreamCount, 1);
    t.is(mp4Inspect.videoFile.subtitleStreams[0].codec_name, 'mov_text');
    t.truthy(movTextPlan.actionMap.v_conv_validate);

    // 1) Standalone Validate on already-playable MP4 with subtitleStreamCount === 0
    const passthroughAgent = createAgentWithScriptedLlm([
        () => ({
            content: null,
            toolCalls: [{
                id: 'p1',
                name: 'compile_and_dry_run_plan',
                arguments: { nodes: [{ id: 'v_val', type: 'validate' }] }
            }]
        }),
        () => ({ content: 'Already playable MP4.', toolCalls: [] })
    ]);
    const mp4Msg = new JobMessage();
    mp4Msg.id = 'msg-mp4';
    mp4Msg.jobId = 'job-mp4';
    mp4Msg.useAgent = true;
    mp4Msg.videoFile = Object.assign(new RemoteFile(), { filename: 'already-playable.mp4' });
    const mp4Plan = await passthroughAgent.plan({
        jobMessage: mp4Msg,
        videoLocalPath: playableMp4,
        otherLocalPaths: []
    });
    t.is(Object.keys(mp4Plan.actionMap).length, 1);
    t.is(mp4Plan.actionMap.v_val.type, ActionType.Validate);

    // 2) Explicit abort_planning tool -> AgentPlanningError with exact code
    const abortAgent = createAgentWithScriptedLlm([
        () => ({
            content: null,
            toolCalls: [{
                id: 'ab1',
                name: 'abort_planning',
                arguments: {
                    code: 'MISSING_REQUIRED_STREAM',
                    reason: 'Required Traditional Chinese subtitle is missing',
                    evidence: 'Only Japanese audio and no subtitles found'
                }
            }]
        })
    ]);
    const abortStreamEvents: any[] = [];
    const abortErr = await t.throwsAsync(
        () => abortAgent.plan({
            jobMessage: mp4Msg,
            videoLocalPath: playableMp4,
            otherLocalPaths: [],
            onStreamEvent: (ev) => { abortStreamEvents.push(ev); }
        }),
        { instanceOf: AgentPlanningError }
    );
    t.is((abortErr as AgentPlanningError).code, 'MISSING_REQUIRED_STREAM');
    t.deepEqual(
        abortStreamEvents.map((e) => e.type),
        ['start', 'assistant_turn', 'tool_result', 'finish']
    );
    const finishEvent = abortStreamEvents[abortStreamEvents.length - 1];
    t.is(finishEvent.status, 'aborted');
    t.is(finishEvent.abortCode, 'MISSING_REQUIRED_STREAM');
    t.is(finishEvent.errorEvidence, 'Only Japanese audio and no subtitles found');

    // 3) 3 consecutive failed dry-runs -> DRY_RUN_RETRY_LIMIT_EXCEEDED
    const threeStrikeAgent = createAgentWithScriptedLlm([
        () => ({ content: null, toolCalls: [{ id: 'f1', name: 'compile_and_dry_run_plan', arguments: { nodes: [] } }] }),
        () => ({ content: null, toolCalls: [{ id: 'f2', name: 'compile_and_dry_run_plan', arguments: { nodes: [] } }] }),
        () => ({ content: null, toolCalls: [{ id: 'f3', name: 'compile_and_dry_run_plan', arguments: { nodes: [] } }] })
    ]);
    const strikeErr = await t.throwsAsync(
        () => threeStrikeAgent.plan({ jobMessage: mp4Msg, videoLocalPath: playableMp4, otherLocalPaths: [] }),
        { instanceOf: AgentPlanningError }
    );
    t.is((strikeErr as AgentPlanningError).code, 'DRY_RUN_RETRY_LIMIT_EXCEEDED');
});

test('ConversionPlanningAgent enforces stream-copy profiles (video_only over default for playable AAC) while downmixing 5.1 AAC', async (t) => {
    const chsSrt = join(tempDir, 'ep08-chs.srt');
    const mkvPlayableAac = join(tempDir, 'ep08-mpeg4-aac-lc-stereo.mkv');
    const mkvSurround51Aac = join(tempDir, 'ep08-mpeg4-aac-51.mkv');
    await writeFile(chsSrt, '1\n00:00:00,100 --> 00:00:01,200\n简体中文对话测试\n');

    await exec('ffmpeg', [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=15:duration=1.5',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=1.5',
        '-i', chsSrt,
        '-map', '0:v:0', '-map', '1:a:0', '-map', '2:0',
        '-c:v', 'mpeg4',
        '-c:a', 'aac', '-ac', '2',
        '-c:s', 'srt',
        '-metadata:s:s:0', 'language=chi',
        '-metadata:s:s:0', 'title=简体中文',
        mkvPlayableAac
    ]);

    let inspectRes: any;
    let rejectedDefaultRes: any;
    let acceptedVideoOnlyRes: any;

    const streamCopyAgent = createAgentWithScriptedLlm([
        () => ({
            content: null,
            toolCalls: [{ id: 'sc1', name: 'inspect_job_media', arguments: {} }]
        }),
        (req) => {
            inspectRes = JSON.parse(req.messages.find((m) => m.toolCallId === 'sc1')!.content!);
            // LLM mistakenly proposes profile="default" despite playable stereo AAC-LC
            return {
                content: null,
                toolCalls: [{
                    id: 'sc2',
                    name: 'compile_and_dry_run_plan',
                    arguments: {
                        nodes: [
                            { id: 'v_ext', type: 'extract', params: { extractorId: 'File', extractFrom: 'VideoFile', extractTarget: 'KeepContainer' } },
                            { id: 's_ext', type: 'extract', params: { extractorId: 'Subtitle', extractFrom: 'VideoFile', extractTarget: 'Subtitle', extraData: { propertyName: 'index', propertyValueRegex: '^2$' } } },
                            {
                                id: 'v_conv',
                                type: 'convert',
                                inputs: [
                                    { role: 'video', fromNodeId: 'v_ext' },
                                    { role: 'subtitle', fromNodeId: 's_ext' }
                                ],
                                params: { profile: 'default' }
                            }
                        ]
                    }
                }]
            };
        },
        (req) => {
            rejectedDefaultRes = JSON.parse(req.messages.find((m) => m.toolCallId === 'sc2')!.content!);
            return {
                content: null,
                toolCalls: [{
                    id: 'sc3',
                    name: 'compile_and_dry_run_plan',
                    arguments: {
                        nodes: [
                            { id: 'v_ext', type: 'extract', params: { extractorId: 'File', extractFrom: 'VideoFile', extractTarget: 'KeepContainer' } },
                            { id: 's_ext', type: 'extract', params: { extractorId: 'Subtitle', extractFrom: 'VideoFile', extractTarget: 'Subtitle', extraData: { propertyName: 'index', propertyValueRegex: '^2$' } } },
                            {
                                id: 'v_conv',
                                type: 'convert',
                                inputs: [
                                    { role: 'video', fromNodeId: 'v_ext' },
                                    { role: 'subtitle', fromNodeId: 's_ext' }
                                ],
                                params: { profile: 'video_only' }
                            }
                        ]
                    }
                }]
            };
        },
        (req) => {
            acceptedVideoOnlyRes = JSON.parse(req.messages.find((m) => m.toolCallId === 'sc3')!.content!);
            return { content: 'Switched to video_only to preserve playable stereo AAC-LC.', toolCalls: [] };
        }
    ]);

    const msg = new JobMessage();
    msg.id = 'msg-streamcopy';
    msg.jobId = 'job-streamcopy';
    msg.useAgent = true;
    msg.videoFile = Object.assign(new RemoteFile(), { filename: 'ep08-webrip.mkv' });

    const plan = await streamCopyAgent.plan({
        jobMessage: msg,
        videoLocalPath: mkvPlayableAac,
        otherLocalPaths: []
    });
    t.is(inspectRes.videoFile.audioStreams[0].profile, 'LC');
    t.true(inspectRes.videoFile.audioStreams[0].isPlayable);
    t.false(rejectedDefaultRes.valid);
    t.is(rejectedDefaultRes.stage, 'compile');
    t.true(rejectedDefaultRes.errors[0].includes('profile="video_only"'));
    t.true(acceptedVideoOnlyRes.valid);
    t.is((plan.actionMap.v_conv as ConvertAction).profile, 'video_only');

    // Multichannel 5.1 AAC (channels=6) is NOT universally playable -> default fails dry-run validation, structured downmixStereo succeeds
    await exec('ffmpeg', [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=15:duration=1.5',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.5',
        '-map', '0:v:0', '-map', '1:a:0',
        '-c:v', 'mpeg4',
        '-c:a', 'aac', '-ac', '6',
        mkvSurround51Aac
    ]);

    let inspect51Res: any;
    let dryRun51DefaultRes: any;
    const surroundAgent = createAgentWithScriptedLlm([
        () => ({
            content: null,
            toolCalls: [{ id: 's51_1', name: 'inspect_job_media', arguments: {} }]
        }),
        (req) => {
            inspect51Res = JSON.parse(req.messages.find((m) => m.toolCallId === 's51_1')!.content!);
            return {
                content: null,
                toolCalls: [{
                    id: 's51_2',
                    name: 'compile_and_dry_run_plan',
                    arguments: {
                        nodes: [
                            { id: 'v_ext', type: 'extract', params: { extractorId: 'File', extractFrom: 'VideoFile', extractTarget: 'KeepContainer' } },
                            { id: 'v_conv', type: 'convert', inputs: [{ role: 'video', fromNodeId: 'v_ext' }], params: { profile: 'default' } }
                        ]
                    }
                }]
            };
        },
        (req) => {
            dryRun51DefaultRes = JSON.parse(req.messages.find((m) => m.toolCallId === 's51_2')!.content!);
            return {
                content: null,
                toolCalls: [{
                    id: 's51_3',
                    name: 'compile_and_dry_run_plan',
                    arguments: {
                        nodes: [
                            { id: 'v_ext', type: 'extract', params: { extractorId: 'File', extractFrom: 'VideoFile', extractTarget: 'KeepContainer' } },
                            {
                                id: 'v_conv',
                                type: 'convert',
                                inputs: [{ role: 'video', fromNodeId: 'v_ext' }],
                                params: {
                                    profile: 'structured',
                                    profileExtraData: {
                                        video: { codec: 'h264', preset: 'veryfast' },
                                        audio: { codec: 'aac', downmixStereo: true }
                                    }
                                }
                            }
                        ]
                    }
                }]
            };
        },
        () => ({ content: 'Downmixed 5.1 AAC to stereo AAC-LC.', toolCalls: [] })
    ]);

    const plan51 = await surroundAgent.plan({
        jobMessage: msg,
        videoLocalPath: mkvSurround51Aac,
        otherLocalPaths: []
    });
    t.false(inspect51Res.videoFile.audioStreams[0].isPlayable);
    t.is(inspect51Res.videoFile.audioStreams[0].channels, 6);
    t.false(dryRun51DefaultRes.valid);
    t.is(dryRun51DefaultRes.stage, 'dry_run');
    t.true(dryRun51DefaultRes.errors[0].includes('downmixStereo=true'));
    t.is((plan51.actionMap.v_conv as ConvertAction).profile, 'structured');

    // container_only and sound_only pass faststart streamability dry-run on playable H.264 MKV,
    // standalone validate rejects non-faststart MP4, and subtitleRequired=true rejects 0-sub passthrough
    const mkvH264Aac = join(tempDir, 'ep09-h264-aac.mkv');
    const nonFaststartMp4 = join(tempDir, 'ep09-nonfaststart.mp4');
    await exec('ffmpeg', [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'color=navy:s=160x120:r=10:d=1.2',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:d=1.2',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-ac', '2',
        mkvH264Aac
    ]);
    await exec('ffmpeg', [
        '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'color=navy:s=160x120:r=10:d=1.2',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:d=1.2',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-ac', '2',
        nonFaststartMp4
    ]);

    let nonFaststartValRes: any;
    const remuxAgent = createAgentWithScriptedLlm([
        () => ({
            content: null,
            toolCalls: [{
                id: 'nf1',
                name: 'compile_and_dry_run_plan',
                arguments: { nodes: [{ id: 'v_val', type: 'validate' }] }
            }]
        }),
        (req) => {
            nonFaststartValRes = JSON.parse(req.messages.find((m) => m.toolCallId === 'nf1')!.content!);
            return {
                content: null,
                toolCalls: [{
                    id: 'nf2',
                    name: 'compile_and_dry_run_plan',
                    arguments: {
                        nodes: [
                            { id: 'v_ext', type: 'extract', params: { extractorId: 'File', extractFrom: 'VideoFile', extractTarget: 'KeepContainer' } },
                            { id: 'v_conv', type: 'convert', inputs: [{ role: 'video', fromNodeId: 'v_ext' }], params: { profile: 'container_only' } }
                        ]
                    }
                }]
            };
        },
        () => ({ content: 'Remuxed non-faststart MP4 via container_only.', toolCalls: [] })
    ]);
    const remuxPlan = await remuxAgent.plan({
        jobMessage: msg,
        videoLocalPath: nonFaststartMp4,
        otherLocalPaths: []
    });
    t.false(nonFaststartValRes.valid);
    t.true(nonFaststartValRes.errors[0].includes('not faststart'));
    t.is((remuxPlan.actionMap.v_conv as ConvertAction).profile, 'container_only');

    // subtitleRequired=true on 0-subtitle playable MP4 deterministically throws MISSING_REQUIRED_STREAM
    const subReqMsg = new JobMessage();
    subReqMsg.id = 'msg-subreq';
    subReqMsg.jobId = 'job-subreq';
    subReqMsg.useAgent = true;
    subReqMsg.agentConfig = { subtitleRequired: true };
    subReqMsg.videoFile = Object.assign(new RemoteFile(), { filename: 'already-playable.mp4' });
    const naughtySubReqAgent = createAgentWithScriptedLlm([
        () => ({
            content: null,
            toolCalls: [{
                id: 'sr1',
                name: 'compile_and_dry_run_plan',
                arguments: { nodes: [{ id: 'v_val', type: 'validate' }] }
            }]
        })
    ]);
    const subReqErr = await t.throwsAsync(
        () => naughtySubReqAgent.plan({
            jobMessage: subReqMsg,
            videoLocalPath: playableMp4,
            otherLocalPaths: []
        }),
        { instanceOf: AgentPlanningError }
    );
    t.is((subReqErr as AgentPlanningError).code, 'MISSING_REQUIRED_STREAM');

    // subtitleRequired=true when subtitles DO exist rejects a subtitle-less convert plan at compile stage
    let missingSubCompileRes: any;
    const mkvSubReqAgent = createAgentWithScriptedLlm([
        () => ({
            content: null,
            toolCalls: [{
                id: 'msr1',
                name: 'compile_and_dry_run_plan',
                arguments: {
                    nodes: [
                        { id: 'v_ext', type: 'extract', params: { extractorId: 'File', extractFrom: 'VideoFile', extractTarget: 'KeepContainer' } },
                        { id: 'v_conv', type: 'convert', inputs: [{ role: 'video', fromNodeId: 'v_ext' }], params: { profile: 'video_only' } }
                    ]
                }
            }]
        }),
        (req) => {
            missingSubCompileRes = JSON.parse(req.messages.find((m) => m.toolCallId === 'msr1')!.content!);
            return {
                content: null,
                toolCalls: [{
                    id: 'msr2',
                    name: 'compile_and_dry_run_plan',
                    arguments: {
                        nodes: [
                            { id: 'v_ext', type: 'extract', params: { extractorId: 'File', extractFrom: 'VideoFile', extractTarget: 'KeepContainer' } },
                            { id: 's_ext', type: 'extract', params: { extractorId: 'Subtitle', extractFrom: 'VideoFile', extractTarget: 'Subtitle', extraData: { propertyName: 'index', propertyValueRegex: '^2$' } } },
                            { id: 'v_conv', type: 'convert', inputs: [{ role: 'video', fromNodeId: 'v_ext' }, { role: 'subtitle', fromNodeId: 's_ext' }], params: { profile: 'video_only' } }
                        ]
                    }
                }]
            };
        },
        () => ({ content: 'Burned required subtitle.', toolCalls: [] })
    ]);
    await mkvSubReqAgent.plan({
        jobMessage: subReqMsg,
        videoLocalPath: mkvPlayableAac,
        otherLocalPaths: []
    });
    t.false(missingSubCompileRes.valid);
    t.is(missingSubCompileRes.stage, 'compile');
    t.true(missingSubCompileRes.errors[0].includes('subtitleRequired is true'));
});

