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

import { TYPES } from '@irohalab/mira-shared';
import { inject, injectable } from 'inversify';
import { connectedSocket, controller, onMessage, payload } from 'inversify-socket-utils';
import { join } from 'path';
import { Socket } from 'socket.io';
import { promisify } from 'util';
import { JobStatus } from '../../domains/JobStatus';
import { DatabaseService } from '../../services/DatabaseService';
import { ConfigManager } from '../../utils/ConfigManager';
import { closeSocketWithError, isFileExists, readToEnd, tailing } from '../log-streaming-helper';
import { verifySession } from '../SocketSessionUtils';

const SAFE_ID_REGEX = /^[A-Za-z0-9_-]+$/;
const WAIT_POLL_MS = 1000;
const sleep = promisify(setTimeout);

@injectable()
@controller('/agent-log')
export class AgentLogController {
    constructor(
        @inject(TYPES.DatabaseService) private _databaseService: DatabaseService,
        @inject(TYPES.ConfigManager) private _configManager: ConfigManager
    ) {
    }

    @onMessage('log_stream')
    public async message(@connectedSocket() socket: Socket, @payload() msg: any): Promise<void> {
        const jobId = msg?.jobId;
        if (!jobId || typeof jobId !== 'string' || !SAFE_ID_REGEX.test(jobId)) {
            closeSocketWithError(socket, 'invalid job id');
            return;
        }
        if (!await verifySession(msg, this._databaseService)) {
            closeSocketWithError(socket, 'no valid session');
            return;
        }

        let job = await this._databaseService.getJobRepository(true).findOne({ id: jobId });
        if (!job) {
            closeSocketWithError(socket, 'job not exists');
            return;
        }

        const agentLogPath = join(this._configManager.jobLogPath(), jobId, 'agent-log.json');

        if (job.status === JobStatus.Queueing || job.status === JobStatus.Running) {
            let checks = 0;
            while (!socket.disconnected && !(await isFileExists(agentLogPath))) {
                await sleep(WAIT_POLL_MS);
                checks++;
                if (checks % 5 === 0) {
                    job = await this._databaseService.getJobRepository(true).findOne({ id: jobId });
                    if (!job || (job.status !== JobStatus.Queueing && job.status !== JobStatus.Running)) {
                        break;
                    }
                }
            }
            if (socket.disconnected) {
                return;
            }
            if (await isFileExists(agentLogPath)) {
                tailing(agentLogPath, socket, true);
            } else {
                socket.emit('log:line_end', 'end of the log');
            }
        } else {
            if (await isFileExists(agentLogPath)) {
                readToEnd(agentLogPath, socket);
            } else {
                socket.emit('log:line_end', 'end of the log');
            }
        }
    }
}
