import { describe, it, expect } from 'vitest';
import { maskSecrets, redactTokens } from '../src/secrets.js';
import { textResult } from '../src/format.js';

describe('secrets', () => {
    it('hides well-known token formats anywhere in a text', () => {
        const text = 'slack xoxb-1234567890-abcdef ghp_abcdefghijklmnopqrstuvwxyz0123456789 Authorization: Bearer abcdefghijklmnopqrstuvwxyz.123 and AKIAABCDEFGHIJKLMNOP';
        const redacted = redactTokens(text);
        expect(redacted).not.toMatch(/xoxb-1|ghp_a|abcdefghijklmnopqrstuvwxyz\.123|AKIAABCD/);
        expect(redacted).toContain('Bearer (token hidden)');
    });

    it('leaves ordinary text alone', () => {
        const text = 'flow sk-ip skip-the-line xoxb short';
        expect(redactTokens(text)).toBe(text);
    });

    it('masks values under secret-looking keys at any depth', () => {
        expect(maskSecrets({ name: 'n', profile: { botToken: 't', list: [{ apiKey: 'k' }] } }))
            .toEqual({ name: 'n', profile: { botToken: '(set, hidden)', list: [{ apiKey: '(set, hidden)' }] } });
    });

    it('every tool result goes through the token net', () => {
        const result = textResult({ out: 'xoxp-1234567890-abcdef' });
        expect((result.content[0] as { text: string }).text).not.toContain('xoxp-1');
    });
});
