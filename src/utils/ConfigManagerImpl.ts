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

import { ConfigManager } from "./ConfigManager";
import * as process from 'process';
import { Options } from 'amqplib';
import * as os from 'os';
import { join, resolve } from 'path';
import { mkdir, readFile, stat, writeFile } from 'fs/promises';
import { injectable } from 'inversify';
import { readFileSync } from 'fs';
import { load as loadYaml } from 'js-yaml';
import { EXEC_MODE_META, JOB_EXECUTOR, LlmConfig, LlmReasoningEffort, LlmWireApi, s3PublicConfig, WebServerConfig } from '../TYPES';
import { TranslationConfigError } from '../domains/TranslationConfigError';
import { MikroORMOptions, NamingStrategy } from '@mikro-orm/core';
import { PostgreSqlDriver, SqlEntityManager } from '@mikro-orm/postgresql';
import { MiraNamingStrategy, ORMConfig } from '@irohalab/mira-shared';
import { Migrator, TSMigrationGenerator } from '@mikro-orm/migrations';
import { randomUUID } from 'crypto';
import { S3ClientConfig } from '@aws-sdk/client-s3';

type AppConfg = {
    amqp: {
        host: string;
        port: number;
        user: string;
        password: string;
    }
    amqpUrl: string;
    appIdHostMap: { [appId: string]: string};
    jobExecProfileDir: string;
    videoTempDir: string;
    maxJobProcessTime: number;
    fileRetentionDays: number;
    failedFileRetentionDays: number;
    maxThreadsToProcess: number;
    WebServer: {
        enableHttps: boolean;
        host: string;
        port: number;
    };
    ApiWebServer: {
        enableHttps: boolean;
        host: string;
        port: number;
    };
    jobLogPath: string;
    jobExpireTime: {Canceled: number, UnrecoverableError: number, Finished: number};
    fontsDir: string;
    albireoRPC: string;
    BangumiProviderAPIBaseUrl?: string;
    storage_type: 'S3' | 'Filesystem';
    s3_config: S3ClientConfig;
    s3PublicConfig: s3PublicConfig;
    llm?: Partial<LlmConfig>;
};

const CWD_PATTERN = /\${cwd}/;
const HOME_PATTERN = /\${home}/;
const PROJECT_ROOT_PATTERN = /\${project_root}/;

@injectable()
export class ConfigManagerImpl implements ConfigManager {
    private readonly _ormConfig: ORMConfig;
    private readonly _config: AppConfg;
    private readonly _llmConfig: LlmConfig;
    private readonly _providerBaseUrl?: string;

    constructor() {
        const ormConfigPath = process.env.ORMCONFIG || resolve(__dirname, '../../ormconfig.json');
        const appConfigPath = process.env.APPCONFIG || resolve(__dirname, '../../config.yml');
        this._ormConfig = JSON.parse(readFileSync(ormConfigPath, { encoding: 'utf-8' }));
        this._config = loadYaml(readFileSync(appConfigPath, { encoding: 'utf-8'})) as AppConfg;
        this._llmConfig = Object.freeze(this.loadLlmConfig());
        this._providerBaseUrl = process.env.MIRA_BANGUMI_PROVIDER_API_BASE_URL || this._config.BangumiProviderAPIBaseUrl;
        if (process.env.START_AS === JOB_EXECUTOR && process.env.EXEC_MODE !== EXEC_MODE_META) {
            this.validateAgentConfig();
        }
    }

    public storageType(): 'S3' | 'Filesystem' {
        return this._config.storage_type ?? 'Filesystem';
    }

    public s3Config(): S3ClientConfig {
        return this._config.s3_config;
    }

    public s3publicConfig(): s3PublicConfig {
        return this._config.s3PublicConfig;
    }

    public subtitleArchiveBucket(): string {
        return process.env.MIRA_SUBTITLE_ARCHIVE_BUCKET;
    }

    public bangumiProviderApiBaseUrl(): string | undefined {
        return this._providerBaseUrl;
    }

    public amqpServerUrl(): string {
        let amqpUrl = process.env.AMQP_URL;
        if (!amqpUrl) {
            amqpUrl = this._config.amqpUrl;
        }
        return amqpUrl;
    }

    public amqpConfig(): Options.Connect {
        const host = this._config.amqp.host || 'localhost';
        const port = this._config.amqp.port || 5672;
        const username = this._config.amqp.user || 'guest';
        const password = this._config.amqp.password || 'guest';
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
        }
    }

    appIdHostMap(): { [p: string]: string } {
        return this._config.appIdHostMap || {};
    }

    public jobProfileDirPath(): string {
        let profileDir = this._config.jobExecProfileDir;
        if (profileDir) {
            profileDir = ConfigManagerImpl.processPath(profileDir);
        } else {
            profileDir = join(os.homedir(), '.mira', 'video-manager');
        }
        return profileDir;
    }

    public videoFileTempDir(): string {
        let videoTempDir = this._config.videoTempDir;
        if (videoTempDir) {
            videoTempDir = ConfigManagerImpl.processPath(videoTempDir);
        } else {
            videoTempDir = join(this.jobProfileDirPath(), 'temp');
        }
        return videoTempDir;
    }

    public async jobExecutorId(): Promise<string> {
        const videoManagerDir = this.jobProfileDirPath();
        let statObj;
        try {
            statObj = await stat(videoManagerDir)
        } catch (err) {
            if (err.code === 'ENOENT') {
                await mkdir(videoManagerDir, {recursive: true});
            }
        }

        if (!statObj.isDirectory()) {
            throw new Error(videoManagerDir + ' exists but not a directory');
        }
        const jobExecutorProfile = join(videoManagerDir, 'jobExecutor');
        let fc = null;
        try {
            fc = await readFile(jobExecutorProfile, {encoding: 'utf-8'});
        } catch (err) {
            if (err.code === 'ENOENT') {
                return await ConfigManagerImpl.writeNewProfile(jobExecutorProfile);
            }
            throw err;
        }

        if (fc) {
            return JSON.parse(fc).id;
        } else {
            return await ConfigManagerImpl.writeNewProfile(jobExecutorProfile);
        }
    }
    public maxJobProcessTime(): number {
        return this._config.maxJobProcessTime;
    }

    public fileRetentionDays(): number {
        return this._config.fileRetentionDays;
    }

    public failedFileRetentionDays(): number {
        return this._config.failedFileRetentionDays;
    }

    public maxThreadsToProcess(): number {
        const maxLogicalCores = os.cpus().length;
        if (this._config.maxThreadsToProcess === 0 || this._config.maxThreadsToProcess >= maxLogicalCores) {
            return 0;
        } else if (this._config.maxThreadsToProcess > 0) {
            return this._config.maxThreadsToProcess;
        } else {
            return maxLogicalCores + this._config.maxThreadsToProcess;
        }
    }

    public getFileUrl(filename: string, jobMessageId: string): string {
        const serverBaseUrl = process.env.SERVER_BASE_URL;
        filename = encodeURIComponent(filename);
        if (serverBaseUrl) {
            return `${serverBaseUrl}/video/output/${jobMessageId}/${filename}`;
        }
        return `${this.WebServerConfig().enableHttps ? 'https' : 'http'}://${this.WebServerConfig().host}:${this.WebServerConfig().port}/video/output/${jobMessageId}/${filename}`;
    }

    public databaseConfig(): MikroORMOptions<PostgreSqlDriver, SqlEntityManager<PostgreSqlDriver>> {
        return Object.assign({
            debug: process.env.NODE_ENV !== 'production',
            driver: PostgreSqlDriver,
            namingStrategy: MiraNamingStrategy,
            extensions: [Migrator],
            migrations: {
                tableName: 'mikro_orm_migrations',
                path: 'dist/migrations',
                pathTs: 'src/migrations',
                glob: '!(*.d).{js,ts}',
                transactional: true,
                disableForeignKeys: true,
                allOrNothing: true,
                dropTables: true,
                safe: false,
                snapshot: true,
                emit: 'ts',
                generator: TSMigrationGenerator
            }
        }, this._ormConfig) as unknown as MikroORMOptions<PostgreSqlDriver, SqlEntityManager<PostgreSqlDriver>>;
    }

    private static async writeNewProfile(profilePath): Promise<string> {
        const myId = randomUUID();
        await writeFile(profilePath, JSON.stringify({id: myId}));
        return myId
    }

    private static processPath(pathStr: string): string {
        const cwd = process.cwd();
        const home = os.homedir();
        const projectRoot = resolve(__dirname, '../../');
        return pathStr.replace(CWD_PATTERN, cwd).replace(HOME_PATTERN, home).replace(PROJECT_ROOT_PATTERN, projectRoot);
    }

    public ApiWebServerConfig(): WebServerConfig {
        return this._config.ApiWebServer as WebServerConfig;
    }

    public WebServerConfig(): WebServerConfig {
        return this._config.WebServer as WebServerConfig;
    }

    public jobLogPath(): string {
        return ConfigManagerImpl.processPath(this._config.jobLogPath);
    }

    public getJobExpireTime(): {Canceled: number, UnrecoverableError: number, Finished: number} {
        if (this._config.jobExpireTime) {
            return this._config.jobExpireTime;
        } else {
            return {Canceled: 1, UnrecoverableError: 5, Finished: 3};
        }
    }

    public fontsDir(): string {
        const fontsDirStr = this._config.fontsDir;
        if (fontsDirStr) {
            return ConfigManagerImpl.processPath(fontsDirStr);
        }
        return null;
    }

    public albireoRPCUrl(): string {
        return this._config.albireoRPC;
    }

    public llmConfig(): LlmConfig {
        return this._llmConfig;
    }

    private loadLlmConfig(): LlmConfig {
        const raw = this._config.llm || {};
        const planningModel = process.env.LLM_PLANNING_MODEL || raw.planningModel || 'gpt-6-luna';
        const wireApi = (process.env.LLM_WIRE_API || raw.wireApi || 'auto') as LlmWireApi;
        const reasoningEffortRaw = process.env.LLM_REASONING_EFFORT || raw.reasoningEffort;
        return {
            apiBaseUrl: process.env.LLM_API_BASE_URL || raw.apiBaseUrl || 'https://api.openai.com/v1',
            apiKey: process.env.LLM_API_KEY
                || process.env.AZURE_OPENAI_API_KEY
                || process.env.OPENAI_API_KEY
                || raw.apiKey
                || '',
            planningModel,
            translationModel: process.env.LLM_TRANSLATION_MODEL || raw.translationModel || planningModel,
            listenerModel: process.env.LLM_LISTENER_MODEL || raw.listenerModel,
            listenerApiBaseUrl: process.env.LLM_LISTENER_API_BASE_URL || raw.listenerApiBaseUrl,
            listenerApiKey: process.env.LLM_LISTENER_API_KEY || raw.listenerApiKey,
            wireApi,
            ...(reasoningEffortRaw ? { reasoningEffort: reasoningEffortRaw as LlmReasoningEffort } : {}),
            planningTimeoutMs: raw.planningTimeoutMs ?? 60000,
            maxPlanningTurns: raw.maxPlanningTurns ?? 6,
            maxDryRunFailures: raw.maxDryRunFailures ?? 3,
            requestTimeoutMs: raw.requestTimeoutMs ?? 60000,
            maxRetries: raw.maxRetries ?? 2,
            agentExtraJobProcessMinutes: raw.agentExtraJobProcessMinutes ?? 15
        };
    }

    private validateAgentConfig(): void {
        if (this._providerBaseUrl) {
            const provider = apiBaseUrl(this._providerBaseUrl, 'BangumiProviderAPIBaseUrl / MIRA_BANGUMI_PROVIDER_API_BASE_URL');
            if (provider.search || provider.hash) {
                throw new Error('BangumiProviderAPIBaseUrl must not include a query or fragment.');
            }
        }

        const llm = this._llmConfig;
        const text = apiBaseUrl(llm.apiBaseUrl, 'llm.apiBaseUrl / LLM_API_BASE_URL');
        if (!Number.isSafeInteger(llm.requestTimeoutMs) || llm.requestTimeoutMs <= 0) {
            throw new Error('llm.requestTimeoutMs must be a positive integer in milliseconds.');
        }
        if (typeof llm.translationModel !== 'string' || !llm.translationModel.trim()) {
            throw new TranslationConfigError('translationModel');
        }
        if (!llm.listenerModel && !llm.listenerApiBaseUrl && !llm.listenerApiKey) {
            return;
        }
        if (typeof llm.listenerModel !== 'string' || !llm.listenerModel.trim()) {
            throw new TranslationConfigError('listenerModel');
        }
        const listener = llm.listenerApiBaseUrl
            ? apiBaseUrl(llm.listenerApiBaseUrl, 'llm.listenerApiBaseUrl / LLM_LISTENER_API_BASE_URL') : text;
        if (listener.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(listener.hostname)) {
            throw new Error('The listener requires HTTPS except on loopback. Check LLM_LISTENER_API_BASE_URL or the shared LLM_API_BASE_URL.');
        }
    }
}

function apiBaseUrl(value: string, setting: string): URL {
    const url = typeof value === 'string' && URL.parse(value);
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new Error(`Invalid ${setting}: use an absolute HTTP(S) URL without embedded credentials.`);
    }
    return url;
}