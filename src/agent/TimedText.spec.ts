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
import { SubtitleWorker } from './translation/SubtitleWorker';
import { decodeSubtitle, parseScript, renderScript, validateLines } from './translation/TimedText';

test('ASS event ordinals survive comments, drawings and repeated overlapping turns', t => {
    const cues = parseScript([
        '[Events]',
        'Format: Layer,Start,End,Style,Actor,MarginL,MarginR,MarginV,Effect,Text',
        'Comment: 0,0:00:00.00,0:00:01.00,Default,,,,,,ignore',
        'Dialogue: 1,0:00:00.10,0:00:01.20,Sign,,,,,,{\\p1}m 0 0 l 1 1',
        'Dialogue: 2,0:00:00.10,0:00:01.20,Subtitle,A,,,,,{\\p1}m 0 0{\\p0}- Wait, please!\\N- OK.',
        'Dialogue: 0,0:00:00.50,0:00:01.20,Subtitles,B,,,,,- Wait, please!\\N- OK.',
        'Dialogue: 1,0:00:00.50,0:00:01.20,Sign,,,,,,OPEN'
    ].join('\n'), 'ass', 2000);
    t.deepEqual(cues.map(c => [c.id, c.startMs, c.endMs, c.kind]), [
        ['c3', 100, 1200, 'dialogue'], ['c4', 500, 1200, 'dialogue'], ['c5', 500, 1200, 'sign']
    ]);
    t.is(cues[0].text, '- Wait, please!\n- OK.');
    t.is(cues[1].text, cues[0].text);
    t.is(cues[0].actor, 'A');
    t.is(cues[0].layer, '2');
    for (const format of ['vtt', 'srt'] as const) {
        const lines = new Map(cues.map(c => [c.id, { text: '你 & 我\n3 < 4', kind: c.kind }]));
        const rendered = renderScript(cues, lines, format);
        t.true(rendered.includes(format === 'vtt' ? '00:00:01.200 line:5%' : '00:00:01,200\n{\\an8}'));
        const reparsed = parseScript(rendered, format, 2000);
        t.is(reparsed[2].text, lines.get('c5').text);
        t.deepEqual(reparsed.map(c => [c.startMs, c.endMs]), cues.map(c => [c.startMs, c.endMs]));
    }
});

test('Source placement survives translation without treating a raised speaker as a sign', t => {
    const cues = parseScript([
        'WEBVTT', '',
        '00:00.100 --> 00:01.000 line:12%,start position:40% size:60% align:start unknown:unsafe',
        '<v Sam>Wait!', '',
        '00:00.200 --> 00:01.100 line:-1', '<c.sign>OPEN</c>'
    ].join('\n'), 'vtt', 1200);
    t.deepEqual(cues.map(c => c.kind), ['dialogue', 'sign']);
    const lines = new Map(cues.map(c => [c.id, { text: c.id === 'c1' ? '等一下！' : '营业中', kind: c.kind }]));
    const rendered = renderScript(cues, lines, 'vtt');
    t.true(rendered.includes('line:12%,start position:40% size:60% align:start\n等一下！'));
    t.true(rendered.includes('line:-1\n营业中'));
    t.notRegex(rendered, /unknown|unsafe/);
    const subrip = renderScript(cues, lines, 'srt');
    t.true(subrip.includes('{\\an8}等一下！'));
    t.false(subrip.includes('{\\an8}营业中'));
    t.deepEqual(parseScript(subrip, 'srt', 1200).map(c => c.text), ['等一下！', '营业中']);
});

test('ASS alignment, style and script coordinates survive as vertical hints, not translated text', t => {
    const cues = parseScript([
        '[Script Info]', 'PlayResY: 720', '[V4+ Styles]', 'Format: Name, Alignment', 'Style: Top,8',
        '[Events]', 'Format: Start, End, Style, Text',
        'Dialogue: 0:00:00.00,0:00:01.00,Top,Hello',
        'Dialogue: 0:00:00.00,0:00:01.00,Default,{\\an8}Hi',
        'Dialogue: 0:00:00.00,0:00:01.00,Sign,{\\pos(200,144)}OPEN'
    ].join('\n'), 'ass', 1000);
    t.deepEqual(cues.map(c => [c.text, c.placement.line]), [['Hello', '5%'], ['Hi', '5%'], ['OPEN', '20%']]);
});

test('SRT and VTT ignore repeated source labels, decode explicit encodings and reject invalid timing', t => {
    const srt = '9\r\n00:00:00,090 --> 00:00:01,000\r\nGo\r\n\r\n9\r\n00:00:00,090 --> 00:00:01,000\r\nGo';
    const decoded = decodeSubtitle(Buffer.from('\ufeff' + srt, 'utf16le'));
    t.deepEqual(parseScript(decoded, 'srt', 1000).map(c => c.id), ['c1', 'c2']);
    const vtt = 'WEBVTT\n\nNOTE ignore\n\nfirst\n00:00.100 --> 00:01.000 align:start\n<v Sam>Hello</v>';
    const [cue] = parseScript(vtt, 'vtt', 1200);
    t.is(cue.text, 'Hello');
    t.is(cue.actor, 'Sam');
    t.is(decodeSubtitle(Buffer.from([0x82, 0xa0]), 'ja'), 'あ');
    t.throws(() => decodeSubtitle(Buffer.from([0xff, 0xf0])));
    t.throws(() => parseScript(srt.replace('01,000', '00,001'), 'srt', 2000));
    t.throws(() => parseScript(srt, 'srt', 300));
    t.throws(() => parseScript(srt.replace('00:00:00,090', '00:60:00,090'), 'srt', 99999999));
});

test('translations must cover the writable IDs exactly, with text and no other payload', t => {
    const line = { id: 'c1', text: '是。' };
    for (const lines of [[], [line, line], [{ ...line, id: 'c2' }], [{ ...line, startMs: 0 }],
        ...['', 'x\n\nz', 'x\u0000', '<i>text</i>', '{\\p1}x', '00:00 --> 00:01'].map(text => [{ ...line, text }])]) {
        t.throws(() => validateLines(lines, ['c1']));
    }
    t.is(validateLines([line], ['c1']).get('c1'), line.text);
});

test('A running subtitle preview can be canceled from the event loop after the worker has warmed up', async t => {
    const controller = new AbortController();
    await using worker = new SubtitleWorker(controller.signal);
    const sample = await worker.run({ type: 'sample', data: Buffer.from('\ufeffHello', 'utf16le') });
    t.deepEqual(sample.sampleCues, ['Hello']);
    const bytes = Buffer.from('1\n00:00:00,000 --> 00:00:01,000\nHello\n\n'.repeat(10000));
    const preview = worker.run({
        type: 'preview', durationMs: 1000, format: 'vtt', source: { bytes, format: 'srt', language: 'en' }
    });
    setImmediate(() => controller.abort());
    await t.throwsAsync(preview, { name: 'AbortError' });
});
