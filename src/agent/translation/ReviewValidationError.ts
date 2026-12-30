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

const hints = {
    'issue ID outside the current section': '上次引用了本批以外的字幕。issues 中的 id 只能取自本次 pairs，不要引用其他场景的 ID。',
    'duplicate issue ID': '上次对同一条字幕报告了多个问题。请合并原因，并给出一条完整的修正译文。',
    'empty issue reason': '上次有问题缺少原因。请为每条问题填写具体的 reason。',
    'empty issue correction': '上次有问题缺少修正译文。请为每条问题填写完整的 correction，不得留空或删除字幕。'
};

export class ReviewValidationError extends Error {
    public readonly hint: string;

    constructor(reason: keyof typeof hints) {
        super(reason);
        this.hint = hints[reason];
    }
}
