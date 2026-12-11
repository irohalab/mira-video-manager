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

export class Migration20261129163000 extends Migration {

  async up(): Promise<void> {
    this.addSql('alter table "video_process_rule" alter column "actions" drop not null;');
    this.addSql('alter table "video_process_rule" add column "useAgent" boolean not null default false;');
    this.addSql('alter table "video_process_rule" add column "agentConfig" jsonb null;');

    this.addSql('alter table "job" alter column "actionMap" drop not null;');
  }

  async down(): Promise<void> {
    this.addSql('update "video_process_rule" set "actions" = \'{}\'::jsonb where "actions" is null;');
    this.addSql('alter table "video_process_rule" alter column "actions" set not null;');
    this.addSql('alter table "video_process_rule" drop column "agentConfig";');
    this.addSql('alter table "video_process_rule" drop column "useAgent";');

    this.addSql('update "job" set "actionMap" = \'{}\'::jsonb where "actionMap" is null;');
    this.addSql('alter table "job" alter column "actionMap" set not null;');
  }

}
