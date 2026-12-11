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

import { PlanningAbortCode } from './ConversionPlanningAgent';

export class AgentPlanningError extends Error {
    constructor(
        public readonly code: PlanningAbortCode,
        public readonly reason: string,
        public readonly evidence?: string
    ) {
        super(`[${code}] ${reason}`);
        this.name = 'AgentPlanningError';
        Object.setPrototypeOf(this, new.target.prototype);
    }

    public toDiagnostics(): Record<string, unknown> {
        return {
            errorType: 'AGENT_PLANNING_ABORTED',
            code: this.code,
            reason: this.reason,
            evidence: this.evidence || null
        };
    }
}
