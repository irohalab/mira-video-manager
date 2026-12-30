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

import { Cue, EncodedScript, hasDialogueCoverage, parseTrack } from './TimedText';

const MAX_SUBTITLE_SAMPLE_CUES = 20;
const SIMPLIFIED_HINT_REGEX = /[这来们说为国个时过发会经动对进着种开实点现将与应关机样无给从长门问间东车风话爱见欢听书语体视题线级数认让识论记设变许际调导层岁师传场报统简体]/g;
const TRADITIONAL_HINT_REGEX = /[這來們說為國個時過發會經動對進著種開實點現將與應關機樣無給從長門問間東車風話愛見歡聽書語體視題線級數認讓識論記設變許際調導層歲師傳場報統繁體]/g;
const JAPANESE_KANA_REGEX = /[\u3040-\u30ff]/g;

export function inspectScript(script: EncodedScript, durationMs: number) {
    const cues = parseTrack(script, durationMs);
    if (!hasDialogueCoverage(cues, durationMs)) {
        return null;
    }
    const dialogue = cues.filter(c => c.kind === 'dialogue');
    return { language: scriptLanguage(dialogue, script.language), count: dialogue.length };
}

function scriptStats(text: string) {
    return {
        simplifiedHintChars: (text.match(SIMPLIFIED_HINT_REGEX) || []).length,
        traditionalHintChars: (text.match(TRADITIONAL_HINT_REGEX) || []).length,
        japaneseKanaChars: (text.match(JAPANESE_KANA_REGEX) || []).length
    };
}

function scriptLanguage(dialogue: Cue[], hint: string): string {
    const text = dialogue.map(c => c.text).join('\n');
    let stats = scriptStats(text);
    const kana = stats.japaneseKanaChars;
    const han = (text.match(/\p{Script=Han}/gu) || []).length;
    const latin = (text.match(/[a-z]/gi) || []).length;
    if (kana && kana * 5 >= han && kana * 4 >= latin) {
        // Bilingual releases often place a Chinese line above its Japanese counterpart.
        const chinese = text.split('\n').filter(line => /\p{Script=Han}/u.test(line) && !/[\u3040-\u30ff]/.test(line));
        if (!hint.startsWith('zh') || chinese.length < dialogue.length / 2) {
            return 'ja';
        }
        stats = scriptStats(chinese.join('\n'));
    }
    if (han && han * 4 >= latin) {
        if (stats.simplifiedHintChars !== stats.traditionalHintChars) {
            return stats.simplifiedHintChars > stats.traditionalHintChars ? 'zh-Hans' : 'zh-Hant';
        }
        return hint.startsWith('zh') ? hint : 'zh';
    }
    if (latin > 1 && (hint === 'und' || /^(zh|ja)/.test(hint) || /\b(the|you|we|she|hello|wait|please)\b/i.test(text))) {
        return 'en';
    }
    return hint;
}

export function subtitleSample(input: string | Uint8Array) {
    const rawText = typeof input === 'string' ? input : decodeSample(input);
    const isAss = rawText.includes('[Script Info]') || rawText.includes('[Events]');
    const lines = rawText.split(/\r?\n/);
    const referencedFonts = new Set<string>();
    const sampleCues: string[] = [];
    let allDialogueText = '';
    let inStyles = false;
    let inEvents = false;
    let fontCol = 1;
    let textCol = 9;
    for (const line of lines) {
        const trimmed = line.trim();
        let text: string;
        if (isAss) {
            if (trimmed.startsWith('[')) {
                inStyles = /^\[V4\+?\s*Styles\]$/i.test(trimmed);
                inEvents = /^\[Events\]$/i.test(trimmed);
                continue;
            }
            if (/^Format:/i.test(trimmed)) {
                const columns = trimmed.slice(7).split(',').map(c => c.trim().toLowerCase());
                if (inStyles && columns.includes('fontname')) {
                    fontCol = columns.indexOf('fontname');
                } else if (inEvents && columns.includes('text')) {
                    textCol = columns.indexOf('text');
                }
                continue;
            }
            if (inStyles && /^Style:/i.test(trimmed)) {
                const font = trimmed.slice(6).split(',')[fontCol]?.trim().replace(/^@/, '');
                if (font) {
                    referencedFonts.add(font);
                }
            }
            if (!inEvents || !/^Dialogue:/i.test(trimmed)) {
                continue;
            }
            const rawCue = trimmed.slice(9).split(',').slice(textCol).join(',');
            const inlineFont = rawCue.match(/\\fn([^\\}]+)/)?.[1];
            if (inlineFont) {
                referencedFonts.add(inlineFont.trim().replace(/^@/, ''));
            }
            text = rawCue.replace(/\{[^}]*\}/g, '').replace(/\\[Nn]/g, ' ').trim();
        } else {
            if (!trimmed || trimmed === 'WEBVTT' || /^\d+$/.test(trimmed) || trimmed.includes('-->')) {
                continue;
            }
            text = trimmed.replace(/<[^>]+>/g, '').trim();
        }
        if (text) {
            allDialogueText += text + '\n';
            if (sampleCues.length < MAX_SUBTITLE_SAMPLE_CUES) {
                sampleCues.push(text.slice(0, 200));
            }
        }
    }
    return {
        detectedFormat: isAss ? 'ass' : lines[0]?.trim().startsWith('WEBVTT') ? 'vtt' : rawText.includes('-->') ? 'srt' : 'text',
        referencedFonts: Array.from(referencedFonts),
        scriptStats: scriptStats(allDialogueText),
        sampleCues
    };
}

function decodeSample(bytes: Uint8Array): string {
    const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
        return buf.subarray(2).toString('utf16le');
    }
    if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
        const swapped = Buffer.from(buf.subarray(2));
        swapped.swap16();
        return swapped.toString('utf16le');
    }
    return buf.toString('utf8').replace(/^\uFEFF/, '');
}
