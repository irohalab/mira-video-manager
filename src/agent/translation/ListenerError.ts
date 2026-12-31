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

// Only locally constructed diagnostics may be copied into job and vertex logs.
export class ListenerError extends Error {
    public static http(status: number, error?: unknown): ListenerError {
        const code = providerErrorCode(error);
        const hints: Record<number, string> = {
            400: 'check the model and audio input format',
            401: 'authentication failed; check the listener API key',
            403: 'access denied; check listener permissions',
            404: 'check the base URL (often /v1) and served model ID',
            413: 'request too large; check the proxy and provider body size limits',
            429: 'rate limit or quota exceeded'
        };
        const hint = code === 'model_not_found' ? 'check the exact served model ID' : hints[status];
        const detail = [code, hint].filter(Boolean).join('; ') || 'provider error';
        return new ListenerError(`HTTP ${status}: ${detail}`);
    }
}

function providerErrorCode(error: unknown): string | undefined {
    if (!error || typeof error !== 'object') {
        return;
    }
    const code = 'code' in error ? error.code : undefined;
    const message = 'message' in error ? error.message : undefined;
    if (code === 'model_not_found' || code === 'DeploymentNotFound' ||
        (typeof message === 'string' && /\bmodel\b.*\b(does not exist|not found)\b/i.test(message))) {
        return 'model_not_found';
    }
    const type = 'type' in error ? error.type : undefined;
    const known = ['invalid_request_error', 'invalid_api_key', 'context_length_exceeded', 'unsupported_parameter',
        'unsupported_value', 'content_filter', 'BadRequestError', 'NotFoundError', 'AuthenticationError'];
    return known.find(value => value === code) || known.find(value => value === type);
}
