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

import { MQMessage, RemoteFile } from '@irohalab/mira-shared';
import { ActionMap } from './ActionMap';
import { FileMapping } from '@irohalab/mira-shared/domain/FileMapping';
import { JobType } from './JobType';
import { AgentConfig } from './AgentConfig';

export class JobMessage implements MQMessage {
    public id: string;
    public jobId: string;
    public bangumiId: string;
    public itemId?: string;
    public subItemId?: string;
    public videoId: string;
    public operation?: 'retranslate';
    public requestId?: string;
    public targetSubtitleLanguage?: string;
    public retranslationError?: string;
    public actions: ActionMap | null;
    public useAgent?: boolean = false;
    public agentConfig?: AgentConfig | null = null;
    public videoFile: RemoteFile;
    public otherFiles: RemoteFile[];
    public fileMapping?: FileMapping;
    public downloadAppId: string;
    public downloadTaskId: string;
    public jobType: JobType;
    public version: string = '2';
}