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

import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { parentPort, Transferable } from 'node:worker_threads';
import { EpisodeTranslator, TranslationCheckpoint } from './EpisodeTranslator';
import { inspectScript, subtitleSample } from './SubtitleAnalysis';
import type { HostRequest, SubtitleHost, SubtitleResults, SubtitleTask, TranslationWork, WorkerMessage } from './SubtitleWorker';
import { hasDialogueCoverage, parseTrack, renderScript } from './TimedText';

const encoder = new TextEncoder();

function send(message: WorkerMessage<SubtitleResults[keyof SubtitleResults]>, transfer: Transferable[] = []) {
    parentPort.postMessage(message, transfer);
}

async function request<T extends HostRequest>(message: T, transfer?: Transferable[]): Promise<Awaited<ReturnType<SubtitleHost[T['type']]>>> {
    send(message, transfer);
    const [result] = await once(parentPort, 'message');
    return result;
}

function checkpoint(bytes: Uint8Array): TranslationCheckpoint {
    try {
        return JSON.parse(new TextDecoder().decode(bytes));
    } catch (error) {
        if (error instanceof SyntaxError) {
            throw new Error('Unreadable translation checkpoint');
        }
        throw error;
    }
}

async function translate(task: TranslationWork, source: ReturnType<typeof parseTrack>, reference?: ReturnType<typeof parseTrack>) {
    const hash = createHash('sha256').update(JSON.stringify(task.header)).update(task.source.bytes);
    if (task.reference) {
        hash.update(task.reference.bytes);
    }
    if (task.audio) {
        for await (const chunk of task.audio) {
            hash.update(chunk);
        }
    }
    const fingerprint = hash.digest('hex');
    let state = task.checkpoint && checkpoint(task.checkpoint);
    const save = () => {
        const bytes = encoder.encode(JSON.stringify(state));
        return request({ type: 'save', args: [bytes] }, [bytes.buffer]);
    };
    if (state?.fingerprint !== fingerprint) {
        const { context, guide } = await request({ type: 'load', args: [] });
        state = { fingerprint, context, guide, checks: {}, drafts: {} };
        await save();
    }
    const translator = new EpisodeTranslator({
        source, reference, durationMs: task.durationMs, audioTrack: task.audioTrack,
        model: task.model, language: task.language, prompt: task.prompt, checkpoint: state, save,
        generate: input => request({type: 'generate', args: [input]}),
        reply: line => request({type: 'reply', args: [line]}),
        compare: (window, refs, names) => request({type: 'compare', args: [window, refs, names]}),
        progress: message => send({type: 'progress', args: [message]})
    });
    return translator.translate();
}

async function execute(task: SubtitleTask) {
    switch (task.type) {
        case 'sample':
            return subtitleSample(task.data);
        case 'inspect':
            return inspectScript(task.source, task.durationMs);
        case 'terms': {
            const state = checkpoint(task.checkpoint);
            return { episodeNo: state.context.episodeNo, proposals: state.proposals };
        }
        case 'preview':
        case 'translate': {
            const source = parseTrack(task.source, task.durationMs);
            if (!hasDialogueCoverage(source, task.durationMs)) {
                throw new Error('Incomplete source dialogue coverage');
            }
            const reference = task.reference && parseTrack(task.reference, task.durationMs);
            const lines = task.type === 'preview' ? new Map(source.map(c => [c.id, { text: `Sample ${c.id}`, kind: c.kind }]))
                : await translate(task, source, reference);
            return encoder.encode(renderScript(source, lines, task.format));
        }
    }
}

async function run(task: SubtitleTask) {
    try {
        const value = await execute(task);
        send({ type: 'result', value }, value instanceof Uint8Array ? [value.buffer] : []);
    } catch (error) {
        send({ type: 'failure', error });
    }
    parentPort.once('message', run);
}

parentPort.once('message', run);
