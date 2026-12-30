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

import { DatabaseService } from '../../services/DatabaseService';
import { ConfigManager } from '../../utils/ConfigManager';
import { inject, injectable } from 'inversify';
import { TYPES } from '@irohalab/mira-shared';
import { connectedSocket, controller, onMessage, payload } from 'inversify-socket-utils';
import { Socket } from 'socket.io';
import { verifySession } from '../SocketSessionUtils';
import { join } from 'path';
import { closeSocketWithError, isFileExists, readToEnd, tailing } from '../log-streaming-helper';
import { ActionType } from '../../domains/ActionType';
import { VertexStatus } from '../../domains/VertexStatus';
import { translatorLogPath } from '../../utils/Logger';

@injectable()
@controller('/vertex-log')
export class VertexLogController {
    constructor(@inject(TYPES.DatabaseService) private _databaseService: DatabaseService,
                @inject(TYPES.ConfigManager) private _configManager: ConfigManager) {
    }

    @onMessage('log_stream')
    public async message(@connectedSocket() socket: Socket, @payload() msg: any): Promise<void> {
        const jobId = msg?.jobId;
        const vertexId = msg?.vertexId;
        if (typeof jobId !== 'string' || typeof vertexId !== 'string' || !jobId || !vertexId) {
            closeSocketWithError(socket, 'no job id or vertex id');
            return;
        }
        if (!await verifySession(msg, this._databaseService)) {
            closeSocketWithError(socket, 'no valid session');
            return;
        }
        const chat = msg.translationChat === true;
        const vertex = await this._databaseService.getVertexRepository(true).findOne({ id: vertexId });
        if (!vertex || vertex.jobId !== jobId || (chat && vertex.actionType !== ActionType.TranslateSubtitle)) {
            closeSocketWithError(socket, 'vertex not exists');
            return;
        }
        const vertexLogPath = chat
            ? translatorLogPath(this._configManager.jobLogPath(), vertex.jobId, vertex.id)
            : join(this._configManager.jobLogPath(), vertex.jobId, `vertex-${vertex.id}.json`);
        const running = vertex.status === VertexStatus.Pending || vertex.status === VertexStatus.Running;
        // A pending translation may not have opened its transcript yet. Tailing waits for it.
        if (!(chat && running) && !await isFileExists(vertexLogPath)) {
            if (chat) {
                socket.emit('log:line_end', 'end of the log');
            } else {
                closeSocketWithError(socket, 'log file does not exist');
            }
            return;
        }
        if (running) {
            tailing(vertexLogPath, socket, true);
        } else {
            readToEnd(vertexLogPath, socket);
        }
    }
}