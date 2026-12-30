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

import { readFile, stat } from 'fs/promises';
import { ScriptFormat, TranslationFormat } from '../../domains/TranslateSubtitleAction';

export type Cue = Readonly<{
    id: string;
    startMs: number;
    endMs: number;
    text: string;
    kind: 'dialogue' | 'sign' | 'lyrics' | 'accessibility';
    actor?: string;
    style?: string;
    layer?: string;
}>;

export interface EncodedScript {
    bytes: Uint8Array;
    format: ScriptFormat;
    language: string;
}

export const MAX_SCRIPT_BYTES = 4 * 1024 * 1024;
const INVALID_TEXT = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufffd\p{Cs}]/u;

export async function readScript(path: string, signal: AbortSignal): Promise<Buffer> {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_SCRIPT_BYTES) {
        throw new Error('Invalid subtitle file size');
    }
    return readFile(path, { signal });
}

export function decodeSubtitle(buffer: Buffer, language?: string): string {
    if (!buffer.length || buffer.length > MAX_SCRIPT_BYTES) {
        throw new Error('Invalid subtitle file size');
    }
    const bom = buffer.length >= 2 && buffer.readUInt16BE(0);
    const encoding = bom === 0xfffe ? 'utf-16le' : bom === 0xfeff ? 'utf-16be' : 'utf-8';
    try {
        return new TextDecoder(encoding, { fatal: true }).decode(buffer);
    } catch {
        const fallback = { ja: 'shift_jis', 'zh-Hans': 'gb18030', 'zh-Hant': 'big5', zh: 'gb18030', en: 'windows-1252' }[language];
        if (encoding === 'utf-8' && fallback && !buffer.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) {
            return new TextDecoder(fallback, { fatal: true }).decode(buffer);
        }
        throw new Error('Undecodable subtitle text');
    }
}

export function parseTrack({ bytes, language, format }: EncodedScript, durationMs: number): readonly Cue[] {
    const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return parseScript(decodeSubtitle(data, language), format, durationMs);
}

export function hasDialogueCoverage(cues: readonly Cue[], durationMs: number): boolean {
    const dialogue = cues.filter(c => c.kind === 'dialogue').sort((a, b) => a.startMs - b.startMs);
    if (!dialogue.length || dialogue.length < Math.floor(durationMs / 30000)) {
        return false;
    }
    if (durationMs < 30000) {
        return true;
    }
    const gaps = [dialogue[0].startMs, durationMs - dialogue.at(-1).endMs,
        ...dialogue.slice(1).map((c, i) => c.startMs - dialogue[i].endMs)];
    return Math.max(...gaps) <= Math.min(240000, durationMs * 0.4);
}

function milliseconds(value: string): number {
    const match = /^(?:(\d{1,3}):)?([0-5]\d):([0-5]\d)[.,](\d{1,3})$/.exec(value.trim());
    if (!match) {
        throw new Error('Malformed subtitle timestamp');
    }
    const [, hours = '0', minutes, seconds, fraction] = match;
    return ((+hours * 60 + +minutes) * 60 + +seconds) * 1000 + +fraction.padEnd(3, '0');
}

function kindOf(text: string, style: string): Cue['kind'] {
    if (/(?:^|[^a-z])(?:signs?|(?:on[-_ ]?)?screen|titles?|typeset(?:ting)?)(?:$|[^a-z])|看板|招牌/i.test(style)) {
        return 'sign';
    }
    if (/song|karaoke|lyric|opening|ending|^(op|ed)\b/i.test(style) || /^[♪♫]/.test(text)) {
        return 'lyrics';
    }
    if (/^(?:\[[^\]]+\]|【[^】]+】|\([^()]+\))$/.test(text)) {
        return 'accessibility';
    }
    return 'dialogue';
}

function plainAss(raw: string): string {
    let drawing = false;
    let text = '';
    for (const part of raw.split(/(\{[^}]*\})/)) {
        if (part.startsWith('{')) {
            for (const match of part.matchAll(/\\p(\d+)|\\r\b/gi)) {
                drawing = Number(match[1] || 0) > 0;
            }
        } else if (!drawing) {
            text += part;
        }
    }
    return text.replace(/\\[Nn]/g, '\n').replace(/\\h/g, ' ').trim();
}

export function parseScript(raw: string, format: ScriptFormat, durationMs: number): readonly Cue[] {
    const cues: Cue[] = [];
    const source = raw.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n').trim();
    if (!Number.isFinite(durationMs) || durationMs <= 0 || INVALID_TEXT.test(source)) {
        throw new Error('Invalid video duration or subtitle encoding');
    }
    let ordinal = 0;
    const add = (start: string, end: string, text: string, actor?: string, style?: string, layer?: string) => {
        const id = `c${ordinal}`;
        const startMs = milliseconds(start);
        const endMs = milliseconds(end);
        if (startMs >= endMs || endMs > durationMs + 250 || text.length > 4096 || cues.length >= 10000) {
            throw new Error(`Invalid subtitle cue ${id}`);
        }
        cues.push(Object.freeze({ id, startMs, endMs, text, kind: kindOf(text, style || ''), actor, style, layer }));
    };
    if (format === 'ass' || format === 'ssa') {
        let inEvents = false;
        let columns = ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text'];
        for (const line of source.split('\n').map(s => s.trim())) {
            if (line.startsWith('[')) {
                inEvents = /^\[events\]$/i.test(line);
            } else if (inEvents && /^format:/i.test(line)) {
                columns = line.slice(7).toLowerCase().split(',').map(col => col.trim());
                if (!columns.includes('start') || !columns.includes('end') || columns.at(-1) !== 'text') {
                    throw new Error('Unsupported ASS event format');
                }
            } else if (inEvents && /^(dialogue|comment):/i.test(line)) {
                ordinal++;
                if (/^comment:/i.test(line)) {
                    continue;
                }
                const fields = line.slice(9).split(',');
                if (fields.length < columns.length) {
                    throw new Error(`Malformed ASS event c${ordinal}`);
                }
                const get = (key: string) => fields[columns.indexOf(key)]?.trim();
                const text = plainAss(fields.slice(columns.length - 1).join(','));
                if (text) {
                    add(get('start'), get('end'), text, get('name') || get('actor'), get('style'), get('layer') || get('marked'));
                }
            }
        }
    } else {
        const blocks = source.split(/\n[ \t]*\n+/);
        if (format === 'vtt' && !/^WEBVTT(?:\s|$)/.test(blocks.shift() || '')) {
            throw new Error('Missing WebVTT header');
        }
        for (const block of blocks) {
            if (format === 'vtt' && /^(NOTE|STYLE|REGION)(?:\s|$)/.test(block)) {
                continue;
            }
            ordinal++;
            const lines = block.split('\n');
            if (!lines[0].includes('-->')) {
                lines.shift();
            }
            const time = /^\s*(\S+)\s+-->\s+(\S+)(?:\s+.*)?$/.exec(lines.shift() || '');
            const payload = lines.join('\n').trim();
            if (!time || payload.includes('-->')) {
                throw new Error(`Malformed timed cue c${ordinal}`);
            }
            const actor = /<v(?:\.[^ >]+)*\s+([^>]+)>/i.exec(payload)?.[1];
            const text = payload.replace(/<[^>\n]+>/g, match => /^<\/?[a-z\d]/i.test(match) ? '' : match)
                .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').trim();
            if (!text) {
                throw new Error(`Empty subtitle cue c${ordinal}`);
            }
            add(time[1], time[2], text, actor);
        }
    }
    if (!cues.length) {
        throw new Error('No timed subtitle cues');
    }
    return Object.freeze(cues);
}

export function validateLines(lines: unknown, ids: string[]): Map<string, string> {
    const remaining = new Set(ids);
    const result = new Map<string, string>();
    if (!Array.isArray(lines) || lines.length !== remaining.size) {
        throw new Error('Incomplete subtitle response');
    }
    for (const line of lines) {
        const text = line?.text;
        if (!remaining.delete(line?.id) || Object.keys(line).length !== 2 ||
            typeof text !== 'string' || !text.trim() || text.length > 4096 || INVALID_TEXT.test(text) ||
            /<[^>\n]*>|-->|[{}]|\\[Nnh]|\t|\n\s*\n/.test(text)) {
            throw new Error('Invalid subtitle response ID or text');
        }
        result.set(line.id, text.trim());
    }
    return result;
}

function timestamp(ms: number, format: TranslationFormat): string {
    const pad = (n: number) => String(Math.floor(n)).padStart(2, '0');
    return `${pad(ms / 3600000)}:${pad(ms / 60000 % 60)}:${pad(ms / 1000 % 60)}` +
        (format === 'vtt' ? '.' : ',') + String(ms % 1000).padStart(3, '0');
}

export function renderScript(cues: readonly Cue[], lines: Map<string, string>, format: TranslationFormat): string {
    const validated = validateLines(Array.from(lines, ([id, text]) => ({ id, text })), cues.map(c => c.id));
    const rendered = (format === 'vtt' ? 'WEBVTT\n\n' : '') + cues.map((cue, i) => {
        const text = validated.get(cue.id).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        return `${i + 1}\n${timestamp(cue.startMs, format)} --> ${timestamp(cue.endMs, format)}\n${text}\n`;
    }).join('\n');
    const parsed = parseScript(rendered, format, Math.max(...cues.map(c => c.endMs)));
    if (parsed.length !== cues.length || cues.some((c, i) => c.startMs !== parsed[i].startMs ||
        c.endMs !== parsed[i].endMs || parsed[i].text !== validated.get(c.id))) {
        throw new Error('Subtitle round-trip failed');
    }
    return rendered;
}
