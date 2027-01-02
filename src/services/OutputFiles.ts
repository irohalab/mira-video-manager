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

import { RemoteFile } from '@irohalab/mira-shared';
import { randomUUID } from 'crypto';
import { basename, extname } from 'path';
import { ActionType } from '../domains/ActionType';
import { SUBTITLE_EXT } from '../domains/FilenameExtensionConstants';
import { JobMessage } from '../domains/JobMessage';
import { Vertex } from '../entity/Vertex';
import { S3UploadFileType } from './S3Service';

export function uploadType(vertex: Vertex): S3UploadFileType {
    const meta = vertex.action?.outputArtifact;
    if (meta?.kind === 'subtitle') {
        return meta.origin === 'ai' && meta.clientPlayable === true ? 'subtitle' : 'archive';
    }

    return SUBTITLE_EXT.includes(extname(vertex.outputPath).toLowerCase()) ? 'subtitle' : 'video';
}

export function retranslationOutput(job: JobMessage, outputs: Vertex[]): Vertex {
    const vertex = outputs[0];
    const meta = vertex?.action?.outputArtifact;
    if (outputs.length !== 1 || !vertex?.outputPath || vertex.actionType !== ActionType.TranslateSubtitle ||
        meta?.kind !== 'subtitle' || meta.origin !== 'ai' || !meta.clientPlayable ||
        !meta.language || meta.language !== job.targetSubtitleLanguage || !['srt', 'vtt'].includes(meta.format) ||
        extname(vertex.outputPath) !== `.${meta.format}`) {
        throw new Error('Expected one translated subtitle for the requested language');
    }
    return vertex;
}

export function subtitleCompleteMessage(job: JobMessage, vertex: Vertex, fileUri: string) {
    const subtitle = new RemoteFile();
    subtitle.filename = basename(vertex.outputPath);
    subtitle.fileUri = fileUri;
    subtitle.artifactMeta = { ...vertex.action.outputArtifact };
    return { id: randomUUID(), version: '1', videoId: job.videoId, bangumiId: job.bangumiId, subtitle };
}
