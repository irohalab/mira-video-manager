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

import { ListeningTrack } from '../../domains/TranslateSubtitleAction';
import { Cue } from './TimedText';

export const OBSERVATIONS = ['meaning', 'negation', 'address', 'register', 'tone', 'culture', 'wordplay', 'unclear'];
const SPEECH_STATUSES = ['matching_speech', 'no_matching_speech', 'uncertain'] as const;
export type SpeechStatus = typeof SPEECH_STATUSES[number];

export interface AudioCheck {
    windowId: string;
    checkedIds: string[];
    speechEvidence: { id: string; status: SpeechStatus }[];
    observations: { id: string; kind: string; detail: string }[];
}

export interface AudioWindow {
    windowId: string;
    startMs: number;
    endMs: number;
    cues: Cue[];
}

export function audioWindows(cues: readonly Cue[], track: ListeningTrack, durationMs: number): AudioWindow[] {
    const windows: AudioWindow[] = [];
    for (const cue of cues.filter(c => c.kind === 'dialogue').sort((a, b) => a.startMs - b.startMs)) {
        const startMs = Math.max(0, track.offsetMs, cue.startMs - 2000);
        const endMs = Math.min(durationMs, cue.endMs + 2000);
        if (cue.startMs < startMs || endMs - startMs > 120000) {
            throw new Error(`Listener cannot cover ${cue.id}`);
        }
        const previous = windows.at(-1);
        if (!previous || endMs - previous.startMs > 120000 || startMs - previous.endMs > 20000) {
            windows.push({ windowId: `w${windows.length + 1}`, cues: [cue], startMs, endMs });
        } else {
            previous.endMs = Math.max(previous.endMs, endMs);
            previous.cues.push(cue);
        }
    }
    return windows;
}

export function validCheck(check: AudioCheck, window: AudioWindow): boolean {
    return audioCheckError(check, window) === undefined;
}

export function audioCheckError(check: AudioCheck, window: AudioWindow, kinds: readonly string[] = OBSERVATIONS): string | undefined {
    if (check?.windowId !== window.windowId) {
        return 'missing or mismatched windowId';
    }
    if (!Array.isArray(check.checkedIds)) {
        return 'missing or invalid checkedIds';
    }
    const ids = new Set(window.cues.map(c => c.id));
    if (check.checkedIds.length !== ids.size) {
        return `checkedIds coverage: expected ${ids.size}, received ${check.checkedIds.length}`;
    }
    if (new Set(check.checkedIds).size !== ids.size) {
        return 'duplicate checkedIds';
    }
    if (!check.checkedIds.every(id => ids.has(id))) {
        return 'unknown cue in checkedIds';
    }
    if (!Array.isArray(check.speechEvidence) || check.speechEvidence.length !== ids.size) {
        return 'incomplete speechEvidence coverage';
    }
    const remaining = new Set(ids);
    for (const entry of check.speechEvidence) {
        if (!remaining.delete(entry?.id) || !SPEECH_STATUSES.includes(entry.status) || Object.keys(entry).length !== 2) {
            return 'invalid or duplicate speechEvidence entry';
        }
    }
    if (!Array.isArray(check.observations)) {
        return 'missing or invalid observations';
    }
    if (Object.keys(check).length !== 4) {
        return 'unexpected fields in audio check';
    }
    const observed = new Set<string>();
    for (const [index, o] of check.observations.entries()) {
        if (!ids.has(o?.id) || observed.has(o.id)) {
            return `unknown or duplicate observations[${index}].id`;
        }
        if (!kinds.includes(o.kind)) {
            return `invalid observations[${index}].kind`;
        }
        if (typeof o.detail !== 'string' || !o.detail.trim() || o.detail.length > 400) {
            return `invalid observations[${index}].detail`;
        }
        if (Object.keys(o).length !== 3) {
            return `unexpected fields in observations[${index}]`;
        }
        observed.add(o.id);
    }
    return undefined;
}
