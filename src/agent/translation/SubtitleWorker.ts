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

import { on } from 'node:events';
import type { ReadableStream } from 'node:stream/web';
import { isMarkedAsUntransferable, Transferable, Worker } from 'node:worker_threads';
import type { ListeningTrack, TranslationFormat } from '../../domains/TranslateSubtitleAction';
import type { EpisodeIO, TranslationCheckpoint } from './EpisodeTranslator';
import type { inspectScript, subtitleSample } from './SubtitleAnalysis';
import type { EncodedScript } from './TimedText';

interface Scripts {
    source: EncodedScript;
    reference?: EncodedScript;
    durationMs: number;
    format: TranslationFormat;
}

export interface TranslationWork extends Scripts {
    type: 'translate';
    header: Record<string, unknown>;
    audio?: ReadableStream<Uint8Array>;
    audioTrack?: ListeningTrack;
    checkpoint?: Uint8Array;
    model: string;
    language: string;
    prompt?: string;
}

export type SubtitleTask =
    | { type: 'inspect'; source: EncodedScript; durationMs: number }
    | { type: 'sample'; data: string | Uint8Array }
    | { type: 'preview' } & Scripts
    | TranslationWork
    | { type: 'terms'; checkpoint: Uint8Array };

export interface SubtitleResults {
    inspect: ReturnType<typeof inspectScript>;
    sample: ReturnType<typeof subtitleSample>;
    preview: Uint8Array;
    translate: Uint8Array;
    terms: Pick<TranslationCheckpoint, 'proposals'> & { episodeNo?: number };
}

export interface SubtitleHost extends Omit<EpisodeIO, 'save'> {
    load: () => Promise<Pick<TranslationCheckpoint, 'context' | 'guide'>>;
    save: (bytes: Uint8Array) => Promise<void>;
}

export type HostRequest = {
    [K in keyof SubtitleHost]: { type: K; args: Parameters<SubtitleHost[K]> }
}[keyof SubtitleHost];

export type WorkerMessage<T> = HostRequest | { type: 'result'; value: T } | { type: 'failure'; error: Error };

// One lazy thread per plan or translation. Each side waits for the other before sending the next request.
export class SubtitleWorker {
    private thread?: Worker;
    private messages?: ReturnType<typeof on>;
    private busy = false;

    constructor(private readonly signal?: AbortSignal) {}

    public async run<T extends SubtitleTask>(task: T, host?: SubtitleHost): Promise<SubtitleResults[T['type']]> {
        this.signal?.throwIfAborted();
        if (this.busy) {
            throw new Error('Subtitle worker is already processing a request');
        }
        if (!this.thread) {
            const entry = require.resolve('./SubtitleThread');
            this.thread = new Worker(entry, {
                execArgv: entry.endsWith('.ts') ? ['-r', require.resolve('ts-node/register/transpile-only')] : [],
                env: {}
            });
            this.messages = on(this.thread, 'message', { signal: this.signal, close: ['exit', 'messageerror'] });
        }
        this.busy = true;
        try {
            this.thread.postMessage(task, transfers(task));
            for (;;) {
                const next = await this.messages.next();
                this.signal?.throwIfAborted();
                if (next.done) {
                    throw new Error('Subtitle worker exited without a result');
                }
                const message: WorkerMessage<SubtitleResults[T['type']]> = next.value[0];
                if (message.type === 'failure') {
                    throw message.error;
                }
                if (message.type === 'result') {
                    return message.value;
                }
                if (!host) {
                    throw new Error('Unexpected I/O request during subtitle inspection');
                }
                if (message.type === 'progress') {
                    host.progress(...message.args);
                    continue;
                }
                const result = await handleRequest(host, message);
                this.signal?.throwIfAborted();
                this.thread.postMessage(result);
            }
        } catch (error) {
            this.signal?.throwIfAborted();
            throw error;
        } finally {
            this.busy = false;
        }
    }

    public async [Symbol.asyncDispose](): Promise<void> {
        await this.thread?.terminate();
    }
}

function handleRequest(host: SubtitleHost, message: Exclude<HostRequest, { type: 'progress' }>) {
    switch (message.type) {
        case 'generate': return host.generate(...message.args);
        case 'reply': return host.reply?.(...message.args);
        case 'compare': return host.compare(...message.args);
        case 'load': return host.load();
        case 'save': return host.save(...message.args);
    }
}

function transfers(task: SubtitleTask): Transferable[] {
    const list = new Set<Transferable>();
    const add = (bytes?: Uint8Array) => {
        // Small Node buffers can share a pool; never detach it.
        if (bytes?.buffer instanceof ArrayBuffer && bytes.byteLength === bytes.buffer.byteLength &&
            !isMarkedAsUntransferable(bytes.buffer)) {
            list.add(bytes.buffer);
        }
    };
    if ('source' in task) {
        add(task.source.bytes);
    }
    if ('reference' in task) {
        add(task.reference?.bytes);
    }
    if ('checkpoint' in task) {
        add(task.checkpoint);
    }
    if (task.type === 'sample' && typeof task.data !== 'string') {
        add(task.data);
    }
    if (task.type === 'translate' && task.audio) {
        list.add(task.audio);
    }
    return [...list];
}
