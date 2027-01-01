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
import test from 'ava';
import { JobMessage } from '../domains/JobMessage';
import { FakeConfigManager } from '../test-helpers/FakeConfigManager';
import { TranslationContext } from './translation/TranslationContext';
import { OpenAiAudioComparisonClient } from './translation/AudioComparison';

const job = Object.assign(new JobMessage(), {
    bangumiId: 'series-1', videoId: 'video-1', fileMapping: { videoId: 'video-1', episodeNo: '4' },
    itemId: 'item-1', subItemId: 'ep-4',
    agentConfig: { translationPrompt: 'private translator note' }
});

const episode = {
    id: 'ep-4', mainItemId: job.itemId, ep: 16, sort: 4, type: 0, episodeType: 0, name: 'Fourth', desc: 'This episode'
};
const metadata = {
    id: job.itemId, mainType: 0, name: '日曜物語', summary: 'Series summary', subItems: [episode],
    properties: { 别名: { value: [{ k: 'English', v: 'Sunday Story' }] }, staff: { value: 'Not a title' } }
};

const itemUrl = 'https://provider.example/api/public/item/main/item-1?subItems=true';
const castUrl = 'https://provider.example/api/public/relation/item/item-1';

function contextClient() {
    const config = new FakeConfigManager();
    config.bangumiProviderApiBaseUrl = () => 'https://provider.example/api/';
    return new TranslationContext(config);
}

test('The public SDK requests only the provider item and relations, without credentials or local job data', async t => {
    const client = contextClient();
    const calls: string[] = [];
    client.fetchFn = async (url, options) => {
        calls.push(String(url));
        t.is(options.method, 'GET');
        t.is(options.redirect, 'error');
        t.false(new Headers(options.headers).has('Authorization'));
        t.is(options.body, undefined);
        if (String(url) === itemUrl) {
            return Response.json({ ...metadata, subItems: [episode, { ...episode, id: 'other', ep: 4, sort: 5, desc: 'Wrong' }] });
        }
        return Response.json({
            mainItems: [{ id: 'c', name: 'Hana', nameCn: '花' }, { id: 'p', name: 'あい' }],
            relatedCharacters: [
                { mainItemId: 'other', relatedCharacterId: 'c' },
                { mainItemId: job.itemId, relatedCharacterId: 'c', relatedCastId: 'p', characterType: 'Lead' }
            ]
        });
    };
    const logs: string[] = [];
    const context = await client.load(job, new AbortController().signal, msg => logs.push(msg));
    t.deepEqual(calls.sort(), [itemUrl, castUrl]);
    t.is(context.episodeNo, 16);
    t.is(context.episodeSummary, 'This episode');
    t.deepEqual(context.series.titles, ['日曜物語', 'Sunday Story']);
    t.deepEqual(context.series.characters, [{ name: 'Hana', aliases: ['花'], role: 'Lead', cast: 'あい' }]);
    t.deepEqual(logs, []);
});

test('Without a subitem ID a unique sort match is usable, even when cast lookup fails', async t => {
    const client = contextClient();
    client.fetchFn = async url => String(url) === castUrl ? new Response(null, { status: 503 }) : Response.json(metadata);
    const logs: string[] = [];
    const context = await client.load({ ...job, subItemId: undefined }, new AbortController().signal, msg => logs.push(msg));
    t.is(context.episodeNo, 16);
    t.is(context.series.summary, 'Series summary');
    t.deepEqual(context.series.characters, []);
    t.true(logs.length > 0);
});

test('Context rejects foreign or ambiguous episodes and excludes specials from continuity', async t => {
    const client = contextClient();
    let data = { ...metadata, id: 'wrong' };
    client.fetchFn = async url => Response.json(String(url) === castUrl ? { mainItems: [], relatedCharacters: [] } : data);
    const controller = new AbortController();
    const load = (input: JobMessage = job) => client.load(input, controller.signal, () => undefined);
    t.deepEqual(await load(), {});
    data = { ...metadata, subItems: [{ ...episode, mainItemId: 'other' }] };
    t.is((await load()).episodeSummary, undefined);
    data = { ...metadata, subItems: [episode, { ...episode, id: 'other', ep: 4, sort: 5 }] };
    const ambiguous = await load({ ...job, subItemId: undefined });
    t.is(ambiguous.episodeNo, undefined);
    t.is(ambiguous.episodeSummary, undefined);
    data = { ...metadata, subItems: [{ ...episode, episodeType: 1 }] };
    const special = await load({ ...job, fileMapping: undefined });
    t.is(special.episodeNo, undefined);
    t.is(special.episodeSummary, 'This episode');
});

test('Legacy jobs never use a Mira ID as a provider ID, and cancellation is not a fallback', async t => {
    const client = contextClient();
    const controller = new AbortController();
    const logs: string[] = [];
    let calls = 0;
    client.fetchFn = async () => {
        calls++;
        controller.abort();
        throw new Error();
    };
    const diagnostic = (message: string) => logs.push(message);
    const unconfigured = new TranslationContext(new FakeConfigManager());
    unconfigured.fetchFn = client.fetchFn;
    t.deepEqual(await unconfigured.load(job, controller.signal, diagnostic), { episodeNo: 4 });
    t.regex(logs[0], /BangumiProviderAPIBaseUrl/);
    const load = (input: JobMessage) => client.load(input, controller.signal, diagnostic);
    t.deepEqual(await load({ ...job, itemId: undefined }), { episodeNo: 4 });
    t.regex(logs[1], /itemId/);
    t.deepEqual(await load({ ...job, itemId: '../private' }), { episodeNo: 4 });
    t.notRegex(logs.join(' '), /private/);
    t.is(calls, 0);
    await t.throwsAsync(() => load(job), { name: 'AbortError' });
});

test('Audio endpoint receives only clip bytes and comparison evidence, never text credentials for a separate server', async t => {
    const config = new FakeConfigManager();
    config.llmConfig = () => ({
        ...new FakeConfigManager().llmConfig(), listenerModel: 'listen', listenerApiBaseUrl: 'https://audio.example/v1'
    });
    const client = new OpenAiAudioComparisonClient(config);
    const result = { windowId: 'w1', checkedIds: ['c1'], speechEvidence: [{ id: 'c1', status: 'uncertain' }], observations: [] };
    client.fetchFn = async (url, init) => {
        t.is(String(url), 'https://audio.example/v1/chat/completions');
        t.false(new Headers(init.headers).has('Authorization'));
        t.is(init.redirect, 'error');
        const body = JSON.parse(init.body as string);
        t.is(body.model, 'listen');
        t.is(body.messages[1].content[1].input_audio.data, Buffer.from('audio').toString('base64'));
        t.regex(body.messages[0].content, /不要转写音频/);
        t.deepEqual(JSON.parse(body.messages[1].content[0].text).cues, [
            { id: 'c1', startMs: 100, endMs: 900, text: 'wait' }
        ]);
        return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }],
            usage: { prompt_tokens: 21, completion_tokens: 5, total_tokens: 26 } });
    };
    let tokens;
    const output = await client.compare({
        audio: Buffer.from('audio'), windowId: 'w1', names: ['Hana'], language: 'ja', dub: false,
        cues: [{ id: 'c1', startMs: 100, endMs: 900, text: 'wait' }],
        signal: new AbortController().signal, onUsage: usage => { tokens = usage; }
    });
    t.deepEqual(output, result);
    t.deepEqual(tokens, { promptTokens: 21, completionTokens: 5, totalTokens: 26 });
});
