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

import { ApiResponse, Configuration, DefaultApi, ItemRelationsWithMainItems, MainItem, MainType, SubItemTypeEnum } from '@irohalab/mira-sdk-fetch';
import { TYPES } from '@irohalab/mira-shared';
import { inject, injectable } from 'inversify';
import { JobMessage } from '../../domains/JobMessage';
import { ConfigManager } from '../../utils/ConfigManager';

interface Character {
    name: string;
    aliases?: string[];
    role?: string;
    cast?: string;
}

interface Facts {
    titles: string[];
    summary?: string;
    characters: Character[];
    year?: number;
    format?: string;
    fetchedAt: number;
}

export interface EpisodeContext {
    episodeNo?: number;
    episodeTitles?: string[];
    episodeSummary?: string;
    series?: Facts;
    sources?: string[];
}

const TITLE_KEYS = new Set([
    '别名', '別名', '中文名', '英文名', '罗马字', '羅馬字', '日文名', '原名', '其他名称', '其他名稱', '简称', '簡稱', '译名', '譯名',
    'alias', 'aliases', 'romaji', 'english', 'title'
]);

@injectable()
export class TranslationContext {
    public fetchFn = fetch;

    constructor(@inject(TYPES.ConfigManager) private config: ConfigManager) {}

    public async load(job: JobMessage, signal: AbortSignal, diagnostic: (msg: string) => void): Promise<EpisodeContext> {
        signal.throwIfAborted();
        const { itemId, subItemId, fileMapping } = job;
        if (fileMapping?.videoId && fileMapping.videoId !== job.videoId) {
            diagnostic('Translation file mapping mismatch; ignoring context and continuity');
            return {};
        }
        const mapped = fileMapping?.episodeNo;
        const order = /^\d+(?:\.\d+)?$/.test(mapped) ? Number(mapped) : undefined;
        const fallback = { episodeNo: Number.isSafeInteger(order) && order > 0 ? order : undefined };
        const baseUrl = this.config.bangumiProviderApiBaseUrl();
        if (!baseUrl || !itemId) {
            diagnostic('Translation context unavailable; using job guidance');
            return fallback;
        }
        const url = URL.parse(baseUrl);
        if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash ||
            typeof itemId !== 'string' || !/^[\w-]{1,128}$/.test(itemId)) {
            diagnostic('Invalid Bangumi provider URL or item ID; using job guidance');
            return fallback;
        }
        const provider = new DefaultApi(new Configuration({ basePath: url.href.replace(/\/+$/, ''), fetchApi: this.fetchFn }));
        const options: RequestInit = { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) };
        const needEpisode = !!subItemId || order !== undefined;
        const [details, relations] = await Promise.allSettled([
            providerData(provider.getMainItemByIdRaw({ id: itemId, subItems: needEpisode ? 'true' : undefined }, options)),
            providerData(provider.getRelationsOfItemRaw({ id: itemId }, options))
        ]);
        signal.throwIfAborted();
        if (details.status === 'rejected') {
            diagnostic('Bangumi provider item request failed; using job guidance');
            return fallback;
        }
        const item = details.value;
        if (item?.id !== itemId || item.mainType !== MainType.Item) {
            diagnostic('Bangumi provider identity mismatch; ignoring context and continuity');
            return {};
        }
        const series: Facts = {
            titles: titles(item),
            summary: clean(item.summary, 1600),
            year: Number(clean(item.publicTime)?.slice(0, 4)) || undefined,
            format: clean(item.subType),
            characters: relations.status === 'fulfilled' ? characters(itemId, relations.value) : [],
            fetchedAt: Date.now()
        };
        if (!series.characters.length || !series.summary) {
            diagnostic('Incomplete series context; using available Bangumi provider metadata');
        }
        const context: EpisodeContext = { series, sources: ['bangumiProvider'] };
        if (!needEpisode) {
            return context;
        }

        // File mappings carry the sort order, which can differ from the episode number.
        const matches = Array.isArray(item.subItems) ? item.subItems.filter(ep =>
            subItemId ? ep?.id === subItemId : ep?.sort === order || ep?.ep === order) : [];
        const [episode] = matches;
        if (matches.length !== 1 || episode.mainItemId !== itemId || episode.type !== SubItemTypeEnum.Episode ||
            (order !== undefined && order !== episode.sort && order !== episode.ep)) {
            diagnostic('Missing or ambiguous provider episode; using series context without continuity');
            return context;
        }
        const episodeNo = episode.ep ?? episode.sort;
        return {
            ...context,
            episodeNo: !episode.episodeType && Number.isSafeInteger(episodeNo) && episodeNo > 0 ? episodeNo : undefined,
            episodeTitles: names([episode.name, episode.nameCn]),
            episodeSummary: clean(episode.desc, 1000) || clean(episode.properties?.summary?.value, 1000)
        };
    }
}

async function providerData<T>(request: Promise<ApiResponse<T>>): Promise<T> {
    const response = await request;
    if (Number(response.raw.headers.get('content-length')) > 1024 * 1024) {
        await response.raw.body?.cancel();
        throw new Error('Bangumi provider response too large');
    }
    return response.value();
}

function titles(item: MainItem): string[] {
    const values: unknown[] = [item.name, item.nameCn];
    for (const [key, property] of Object.entries(item.properties || {})) {
        if (!TITLE_KEYS.has(key.normalize('NFKC').trim().toLowerCase()) && !TITLE_KEYS.has(property?.bgmKey)) {
            continue;
        }
        const value = property?.value;
        for (const entry of Array.isArray(value) ? value : [value]) {
            values.push(typeof entry === 'string' ? entry : entry?.v);
        }
    }
    return names(values);
}

function characters(itemId: string, relations: ItemRelationsWithMainItems): Character[] {
    if (!Array.isArray(relations?.mainItems) || !Array.isArray(relations.relatedCharacters)) {
        return [];
    }
    const items = new Map(relations.mainItems.filter(item => item?.id).map(item => [item.id, item]));
    const result: Character[] = [];
    for (const relation of relations.relatedCharacters) {
        if (relation?.mainItemId !== itemId || !relation.relatedCharacterId) {
            continue;
        }
        const character = items.get(relation.relatedCharacterId);
        const name = clean(character?.name) || clean(character?.nameCn);
        if (!name) {
            continue;
        }
        const actor = items.get(relation.relatedCastId);
        result.push({
            name, aliases: names([character.nameCn]).filter(alias => alias !== name),
            role: clean(relation.characterType) || clean(relation.relationType),
            cast: clean(actor?.name) || clean(actor?.nameCn)
        });
        if (result.length === 60) {
            break;
        }
    }
    return result;
}

function clean(value: unknown, max = 128): string {
    if (typeof value === 'string') {
        return value.replace(/~![\s\S]*?!~|<[^>]+>|https?:\/\/\S+/g, '').trim().slice(0, max) || undefined;
    }
}

function names(list: unknown): string[] {
    return Array.isArray(list) ? [...new Set(list.slice(0, 16).map(n => clean(n)).filter(Boolean))] : [];
}
