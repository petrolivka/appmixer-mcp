/**
 * Keeping secrets out of tool results. Secrets never go through the chat
 * (decided 2026-11-30), and connectors do not mark which of their fields are
 * secret, so two nets catch them: values under secret-looking keys, and
 * values that look like well-known token formats wherever they appear (a
 * connector's account profile, a log record, a component's output).
 */

/** Keys treated as secrets, by name. */
export const SECRET_KEY = /secret|password|passwd|pwd|token|private|credential|signing|cert|salt|key/i;

export const HIDDEN = '(set, hidden)';

/** A copy of a JSON value with every non-empty string under a secret-looking key hidden. */
export function maskSecrets(value: unknown, key = ''): unknown {
    if (Array.isArray(value)) return value.map(item => maskSecrets(item, key));
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, item]) => [k, maskSecrets(item, k)]));
    }
    return typeof value === 'string' && value !== '' && SECRET_KEY.test(key) ? HIDDEN : value;
}

/** Token formats that are secret wherever they appear. */
const TOKEN_PATTERNS: RegExp[] = [
    /\bxox[abposre]-[A-Za-z0-9-]{10,}/g,                       // Slack
    /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g, // GitHub
    /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g,                // Anthropic, OpenAI
    /\bAKIA[0-9A-Z]{16}\b/g,                                   // AWS access key ID
    /\bya29\.[A-Za-z0-9_-]{20,}/g,                             // Google OAuth access token
    /\b(Bearer\s+)[A-Za-z0-9._~+/-]{20,}=*/g                   // Authorization header values
];

/** Text with every well-known token format replaced. */
export function redactTokens(text: string): string {
    let result = text;
    for (const pattern of TOKEN_PATTERNS) {
        result = result.replace(pattern, (_match, prefix?: string) =>
            `${typeof prefix === 'string' ? prefix : ''}(token hidden)`);
    }
    return result;
}
