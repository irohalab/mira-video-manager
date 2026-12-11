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

import { spawn } from 'child_process';
import { copyFile, mkdir, readdir } from 'fs/promises';
import { basename, extname, join } from 'path';
import { ExtractAction } from '../../domains/ExtractAction';
import { OtherStreamInfo } from '../../domains/Media/StreamInfo';
import { Vertex } from '../../entity/Vertex';
import { getStreamsWithFfprobe } from '../../utils/VideoProber';
import { Extractor, ExtractorLogger } from './Extractor';

const ATTACHMENT_DUMP_TIMEOUT = 15000;
const FONT_EXTS = new Set(['.ttf', '.otf', '.ttc', '.woff', '.woff2']);
const FONT_MIME_PATTERN = /font|truetype|opentype|sfnt/i;

function isFontAttachment(stream: OtherStreamInfo): boolean {
    const filename = stream.tags?.filename || '';
    const ext = extname(filename).toLowerCase();
    if (FONT_EXTS.has(ext)) {
        return true;
    }
    const mime = stream.tags?.mimetype || '';
    if (FONT_MIME_PATTERN.test(mime)) {
        return true;
    }
    const codec = (stream.codec_name || '').toLowerCase();
    return codec === 'ttf' || codec === 'otf';
}

/**
 * Extracts muxed MKV font attachments into a job-local directory and seeds it with
 * server-installed fonts from ConfigManager.fontsDir() so libass can resolve both.
 */
export class FontAttachmentExtractor implements Extractor {
    public static Id = 'FontAttachment';
    public action: ExtractAction;
    private inputPath: string = null;

    constructor(
        public vertex: Vertex,
        public logger: ExtractorLogger,
        private configuredFontsDir: string = ''
    ) {
        this.action = this.vertex.action as ExtractAction;
    }

    public async extractCMD(): Promise<string[] | null> {
        const fontsOutDir = `${this.vertex.outputPath}-fonts`;
        await mkdir(fontsOutDir, { recursive: true });

        if (this.configuredFontsDir) {
            try {
                const entries = await readdir(this.configuredFontsDir, { withFileTypes: true });
                for (const entry of entries) {
                    if (entry.isFile() && FONT_EXTS.has(extname(entry.name).toLowerCase())) {
                        await copyFile(
                            join(this.configuredFontsDir, entry.name),
                            join(fontsOutDir, basename(entry.name))
                        );
                    }
                }
            } catch (err) {
                this.logger(`Skipping configured fontsDir copy: ${err?.message || err}`, 'warn');
            }
        }

        const streams = await getStreamsWithFfprobe(this.action.videoFilePath);
        const attachmentStreams = streams.filter(
            (s): s is OtherStreamInfo => s.codec_type === 'attachment' && isFontAttachment(s)
        );

        if (attachmentStreams.length > 0) {
            const dumpArgs: string[] = ['-y', '-v', 'error'];
            for (const stream of attachmentStreams) {
                const rawName = stream.tags?.filename || `attachment-${stream.index}.ttf`;
                const safeName = basename(rawName) || `attachment-${stream.index}.ttf`;
                dumpArgs.push(`-dump_attachment:${stream.index}`, join(fontsOutDir, safeName));
            }
            dumpArgs.push('-i', this.action.videoFilePath, '-t', '0', '-f', 'null', '-');
            await this.runDumpAttachments(dumpArgs);
            this.logger(`Extracted ${attachmentStreams.length} attachment stream(s) to ${fontsOutDir}`, 'info');
        } else {
            this.logger('No attachment streams found in input container', 'info');
        }

        this.inputPath = fontsOutDir;
        this.vertex.outputPath = fontsOutDir;
        return null;
    }

    public getInputPath(): string | null {
        return this.inputPath;
    }

    private runDumpAttachments(args: string[]): Promise<void> {
        return new Promise((resolve, reject) => {
            const child = spawn('ffmpeg', args, {
                timeout: ATTACHMENT_DUMP_TIMEOUT,
                stdio: 'pipe'
            });
            let stderr = '';
            child.stderr.on('data', (chunk) => {
                stderr += chunk.toString();
            });
            child.on('error', reject);
            child.on('close', (code) => {
                if (code !== 0) {
                    reject(new Error(stderr.trim() || `ffmpeg attachment dump exited with code ${code}`));
                    return;
                }
                resolve();
            });
        });
    }
}
