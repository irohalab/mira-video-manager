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

import { ConfigManager } from '../utils/ConfigManager';
import { Options } from 'amqplib';
import { injectable } from 'inversify';
import { resolve, join } from 'path';
import { LlmConfig, s3PublicConfig, WebServerConfig } from '../TYPES';
import { NotImplementException } from '@irohalab/mira-shared';
import { MikroORMOptions } from '@mikro-orm/core';
import { PostgreSqlDriver, SqlEntityManager } from '@mikro-orm/postgresql';
import { nanoid } from 'nanoid';
import { S3ClientConfig } from '@aws-sdk/client-s3';

@injectable()
export class FakeConfigManager implements ConfigManager {
    s3publicConfig(): s3PublicConfig {
        throw new Error('Method not implemented.');
    }
    storageType(): 'S3' | 'Filesystem' {
        return 'Filesystem';
    }
    public subtitleArchiveBucket(): string {
        return '';
    }
    public bangumiProviderApiBaseUrl(): string | undefined {
        return undefined;
    }
    s3Config(): S3ClientConfig {
        throw new Error('Method not implemented.');
    }

    failedFileRetentionDays(): number {
        return 5;
    }
    maxJobProcessTime(): number {
        return 10;
    }
    fileRetentionDays(): number {
        return 1;
    }
    maxThreadsToProcess(): number {
        return 0;
    }
    public profilePath: string;

    amqpConfig(): Options.Connect {
        const host = 'localhost';
        const port = 5672;
        const username = 'guest';
        const password = 'guest';
        return {
            protocol: 'amqp',
            hostname: host,
            port,
            username,
            password,
            locale: 'en_US',
            frameMax: 0,
            heartbeat: 0,
            vhost: '/'
        };
    }

    amqpServerUrl(): string {
        return process.env.AMQP_URL;
    }

    appIdHostMap(): { [p: string]: string } {
        return {
            test_instance: 'http://localhost/'
        };
    }

    getFileUrl(filename: string, jobMessageId: string): string {
        return '';
    }

    jobExecutorId(): Promise<string> {
        return Promise.resolve(`JobManager${nanoid(4)}`);
    }

    jobProfileDirPath(): string {
        return this.profilePath ? this.profilePath : resolve(__dirname, '../../temp');
    }

    videoFileTempDir(): string {
        return join(this.jobProfileDirPath(), 'video');
    }

    databaseConfig(): MikroORMOptions<PostgreSqlDriver, SqlEntityManager<PostgreSqlDriver>> {
        throw new NotImplementException();
    }

    public ApiWebServerConfig(): WebServerConfig {
        return {
            enableHttps: false,
            host: 'localhost',
            port: 8083
        };
    }

    public WebServerConfig(): WebServerConfig {
        return {
            enableHttps: false,
            host: 'localhost',
            port: 8082
        };
    }

    public jobLogPath(): string {
        return join(this.jobProfileDirPath(), 'log');
    }

    public getJobExpireTime(): { Canceled: number; UnrecoverableError: number; Finished: number } {
        return {Canceled: 1, Finished: 1, UnrecoverableError: 1};
    }

    public fontsDir(): string {
        return '';
    }

    public albireoRPCUrl(): string {
        return 'http://localhost:8080';
    }

    public llmConfig(): LlmConfig {
        return {
            apiBaseUrl: 'http://localhost:11434/v1',
            apiKey: 'test-key',
            planningModel: 'test-planning-model',
            translationModel: 'test-translation-model',
            wireApi: 'auto',
            planningTimeoutMs: 5000,
            maxPlanningTurns: 6,
            maxDryRunFailures: 3,
            requestTimeoutMs: 5000,
            maxRetries: 1,
            agentExtraJobProcessMinutes: 15
        };
    }
}