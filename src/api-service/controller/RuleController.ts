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

import {
    BaseHttpController,
    controller,
    httpDelete,
    httpGet,
    httpPost,
    httpPut, IHttpActionResult,
    interfaces, request,
    requestParam
} from 'inversify-express-utils';
import { Request } from 'express';
import { VideoProcessRule } from '../../entity/VideoProcessRule';
import { ConditionParser } from '../../utils/ConditionParser';
import {
    DOWNLOAD_MESSAGE_EXCHANGE, JsonResultFactory,
    RabbitMQService,
    RemoteFile,
    TokenCheckException,
    TYPES
} from '@irohalab/mira-shared';
import { ActionType } from '../../domains/ActionType';
import { ExtractAction } from '../../domains/ExtractAction';
import { translationLanguage, validateAndNormalizeAgentConfig } from '../../domains/AgentConfig';
import { GuideConflict } from '../../domains/GuideConflict';
import { RuleValidationError } from '../../domains/RuleValidationError';
import { NotFoundError } from '@mikro-orm/core';
import { DatabaseService } from '../../services/DatabaseService';
import { getStdLogger } from '../../utils/Logger';
import { ConfigManager } from '../../utils/ConfigManager';
import { readdir } from 'fs/promises';
import { extname, join } from 'path';
import { Font, FontCollection, open as openFont } from 'fontkit';
import { inject } from 'inversify';
import { ConvertMessage } from '../../domains/ConvertMessage';
import { KEY_DOWNLOAD_MESSAGE } from '../../TYPES';

const logger = getStdLogger();

@controller('/rule')
export class RuleController extends BaseHttpController implements interfaces.Controller {
    private readonly _fontsDir: string;
    private fontFileNameMap = new Map<string, string>();
    constructor(@inject(TYPES.DatabaseService) private _databaseService: DatabaseService,
                @inject(TYPES.ConfigManager) private _configManager: ConfigManager,
                @inject(TYPES.RabbitMQService) private _mqService: RabbitMQService) {
        super();
        this._fontsDir = this._configManager.fontsDir();
    }

    @httpGet('/')
    public async getRules(): Promise<IHttpActionResult> {
        try {
            const rules = await this._databaseService.getVideoProcessRuleRepository(true).findAll();
            return this.json({
                data: rules,
                status: 0
            });
        } catch (ex) {
            logger.warn(ex);
            return JsonResultFactory(500);
        }
    }

    @httpGet('/bangumi/:id')
    public async getRulesByBangumiId(@requestParam('id') bangumiId: string): Promise<IHttpActionResult> {
        try {
            const rules = await this._databaseService.getVideoProcessRuleRepository(true).findByBangumiId(bangumiId);
            return this.json({
                data: rules,
                status: 0
            });
        } catch (ex) {
            logger.warn(ex);
            return JsonResultFactory(500);
        }
    }

    @httpGet('/bangumi/:id/translation-guide/:language')
    public async getGuide(req: Request): Promise<IHttpActionResult> {
        return this.translationGuide(req, false);
    }

    @httpPut('/bangumi/:id/translation-guide/:language')
    public async editGuide(req: Request): Promise<IHttpActionResult> {
        return this.translationGuide(req, true);
    }

    @httpPost('/video-file')
    public async convertExistingVideoFile(@request() req: Request): Promise<IHttpActionResult> {
        const data = req.body;
        const convertMessage = Object.assign(new ConvertMessage(), { itemId: data.itemId, subItemId: data.subItemId });
        convertMessage.bangumiId = data.bangumiId;
        convertMessage.videoId = data.videoFileId;
        convertMessage.videoFile = new RemoteFile();
        convertMessage.videoFile.fileUri = data.fileUrl;
        convertMessage.videoFile.filename = data.filename;
        convertMessage.otherFiles = [];
        await this._mqService.publish(DOWNLOAD_MESSAGE_EXCHANGE, KEY_DOWNLOAD_MESSAGE, convertMessage);
        return this.json({'message': 'OK', status: 0});
    }

    @httpPost('/')
    public async addRule(req: Request): Promise<IHttpActionResult> {
        const payload = req.body as VideoProcessRule;
        try {
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
                throw new RuleValidationError('Request body must be a JSON object');
            }
            if (payload.priority !== undefined && payload.priority !== null &&
                (typeof payload.priority !== 'number' || !Number.isInteger(payload.priority))) {
                throw new RuleValidationError('rule.priority must be an integer');
            }
            const rule = new VideoProcessRule();
            if (payload.id) {
                rule.id = payload.id;
            }
            rule.name = payload.name;
            rule.bangumiId = payload.bangumiId;
            rule.videoFileId = payload.videoFileId;
            rule.condition = payload.condition;
            rule.priority = payload.priority ?? 0;
            this.validateAndApplyRuleMode(rule, payload);

            const result = await this._databaseService.getVideoProcessRuleRepository(true).save(rule);
            return this.json({
                data: result,
                status: 0
            });
        } catch (ex) {
            logger.warn(ex);
            if (this.isClientRuleError(ex)) {
                return JsonResultFactory(400, {
                    message: ex.message,
                    status: 1
                });
            }
            return JsonResultFactory(500);
        }
    }

    @httpPut('/:id')
    public async updateRule(req: Request): Promise<IHttpActionResult> {
        const ruleId = req.params.id;
        const updateRule = req.body as Partial<VideoProcessRule>;
        try {
            if (!updateRule || typeof updateRule !== 'object' || Array.isArray(updateRule)) {
                throw new RuleValidationError('Request body must be a JSON object');
            }
            if (updateRule.priority !== undefined && updateRule.priority !== null &&
                (typeof updateRule.priority !== 'number' || !Number.isInteger(updateRule.priority))) {
                throw new RuleValidationError('rule.priority must be an integer');
            }
            const repo = this._databaseService.getVideoProcessRuleRepository(true);
            const rule = await repo.findOneOrFail({ id: ruleId });
            rule.name = updateRule.name;
            rule.condition = updateRule.condition;
            if (updateRule.priority !== undefined && updateRule.priority !== null) {
                rule.priority = updateRule.priority;
            }
            this.validateAndApplyRuleMode(rule, updateRule);
            await repo.save(rule);
            return this.json({
                status: 0,
                data: rule
            });
        } catch (ex) {
            logger.warn(ex);
            if (this.isClientRuleError(ex)) {
                return JsonResultFactory(400, {
                    message: ex.message,
                    status: 1
                });
            }
            if (ex instanceof NotFoundError) {
                return JsonResultFactory(404, {
                    message: ex.message,
                    status: 1
                });
            }
            return JsonResultFactory(500);
        }
    }

    @httpDelete('/:id')
    public async deleteRule(@requestParam('id') id: string): Promise<IHttpActionResult> {
        try {
            await this._databaseService.getVideoProcessRuleRepository(true).nativeDelete({id});
            return this.json({
                status: 0,
                data: null,
                message: 'OK'
            });
        } catch (ex) {
            logger.warn(ex);
            return JsonResultFactory(500);
        }
    }

    @httpPost('/condition')
    public async checkCondition(req: Request): Promise<IHttpActionResult> {
        const condition = req.body.condition;
        const conditionParser = new ConditionParser(condition, null, null);
        const result = {} as any;
        try {
            conditionParser.tokenCheck();
        } catch (ex) {
            if (ex instanceof TokenCheckException) {
                result.type = ex.type;
                result.message = ex.message;
                result.range = ex.range;
            } else {
                result.message = ex.message;
                result.type = 'unknown';
            }
        }
        return this.json({
            status: result.type ? -1 : 0,
            data: result
        });
    }

    @httpGet('/font')
    public async listFontName(): Promise<IHttpActionResult> {
        const fsDirentList = await readdir(this._fontsDir, {encoding: 'utf-8', withFileTypes: true});
        const fontFileList = fsDirentList.filter(f => {
            if(f.isFile()) {
                const ext = extname(f.name).toLowerCase();
                return ext === '.ttf' || ext === '.otf';
            } else {
                return false;
            }
        }).map(f => join(this._fontsDir, f.name));
        const result = [];
        let fontName: string;
        for (const fontFilePath of fontFileList) {
            if (this.fontFileNameMap.has(fontFilePath)) {
                result.push(this.fontFileNameMap.get(fontFilePath));
            } else {
                fontName = await this.readFontName(fontFilePath);
                if (fontName) {
                    this.fontFileNameMap.set(fontFilePath, fontName);
                    result.push(fontName);
                }
            }
        }
        return this.json({
            data: result,
            status: 0
        });
    }

    public async uploadFontFile(req: Request): Promise<IHttpActionResult> {
        // TODO: finish this API
        return Promise.resolve(undefined);
    }

    private async translationGuide(req: Request, edit: boolean): Promise<IHttpActionResult> {
        try {
            const bangumiId = req.params.id;
            if (!/^[\w-]{1,128}$/.test(bangumiId)) {
                throw new RuleValidationError('Invalid bangumi ID');
            }
            const key = { bangumiId, language: translationLanguage(req.params.language) };
            const repo = this._databaseService.getTranslationGuideRepository(true);
            const data = edit ? await repo.edit(key, req.body) : await repo.get(key);
            return this.json({ status: 0, data });
        } catch (error) {
            if (error instanceof RuleValidationError || error instanceof GuideConflict) {
                return JsonResultFactory(error instanceof GuideConflict ? 409 : 400, { status: 1, message: error.message });
            }
            logger.error('Translation guide operation failed');
            return JsonResultFactory(500);
        }
    }

    private validateAndApplyRuleMode(rule: VideoProcessRule, payload: Partial<VideoProcessRule>): void {
        if (payload.condition !== undefined && payload.condition !== null) {
            if (typeof payload.condition !== 'string') {
                throw new RuleValidationError('rule.condition must be a string or null');
            }
            if (payload.condition.length > 0) {
                try {
                    const conditionParser = new ConditionParser(payload.condition, null, null);
                    conditionParser.tokenCheck();
                } catch (condEx) {
                    throw new RuleValidationError(
                        `Invalid rule condition: ${(condEx as Error)?.message || String(condEx)}`
                    );
                }
            }
        }
        if (payload.useAgent === true) {
            rule.useAgent = true;
            rule.agentConfig = validateAndNormalizeAgentConfig(payload.agentConfig);
            rule.actions = null;
            return;
        }
        if (payload.useAgent !== undefined && payload.useAgent !== false) {
            throw new RuleValidationError('useAgent must be a boolean');
        }
        rule.useAgent = false;
        rule.agentConfig = null;
        if (!payload.actions || typeof payload.actions !== 'object' || Array.isArray(payload.actions)) {
            throw new RuleValidationError('actions must be a non-empty ActionMap object when useAgent is false');
        }
        const actionKeys = Object.keys(payload.actions);
        if (actionKeys.length === 0) {
            throw new RuleValidationError('actions cannot be empty when useAgent is false');
        }
        for (const actId of actionKeys) {
            const action = payload.actions[actId];
            if (!action || typeof action !== 'object' || Array.isArray(action)) {
                throw new RuleValidationError(`Action "${actId}" must be a valid action object`);
            }
            if (action.type === ActionType.Extract && !(action as ExtractAction).extractorId) {
                throw new RuleValidationError(`Extract action "${actId}" is missing required extractorId`);
            }
            if (action.type === ActionType.TranslateSubtitle) {
                throw new RuleValidationError('Subtitle translation requires an Agent rule');
            }
        }
        rule.actions = payload.actions;
    }

    private isClientRuleError(ex: unknown): ex is RuleValidationError | TokenCheckException {
        return ex instanceof RuleValidationError || ex instanceof TokenCheckException;
    }

    private async readFontName(fontPath: string): Promise<string> {
        try {
            const result = await openFont(fontPath);
            const fontCollection = result as FontCollection;
            let fontNames: string;
            if (fontCollection && fontCollection.fonts) {
                fontNames = fontCollection.fonts.map(f => f.fullName).join(', ');
            } else {
                fontNames = (result as Font).fullName;
            }
            return fontNames;
        } catch (ex) {
            logger.warn(ex);
            return null;
        }
    }
}