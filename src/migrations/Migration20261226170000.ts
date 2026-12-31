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

import { Migration } from '@mikro-orm/migrations';

export class Migration20261226170000 extends Migration {
    public async up(): Promise<void> {
        this.addSql('alter table "vertex" drop constraint if exists "vertex_actionType_check";');
        this.addSql(`alter table "vertex" add constraint "vertex_actionType_check" check
            ("actionType" in ('convert', 'copy', 'fragment', 'merge', 'extract', 'validate', 'translate_subtitle'));`);
        this.addSql(`create table "translation_guide" (
            "bangumiId" varchar(255) not null, "language" varchar(255) not null,
            "revision" integer not null default 0, "prompt" text not null default '',
            "approvedTerms" jsonb not null default '[]', "suggestions" jsonb not null default '[]',
            "decidedIds" jsonb not null default '[]', primary key ("bangumiId", "language")
        );`);
    }

    public async down(): Promise<void> {
        this.addSql('alter table "vertex" drop constraint if exists "vertex_actionType_check";');
        this.addSql(`alter table "vertex" add constraint "vertex_actionType_check" check
            ("actionType" in ('convert', 'copy', 'fragment', 'merge', 'extract', 'validate'));`);
        this.addSql('drop table "translation_guide";');
    }
}
