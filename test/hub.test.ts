import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAppmixerServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { mergeHubSettings } from '../src/tools/hub.js';
import { describeQuotaManager, quotaSource } from '../src/tools/operations.js';
import { futureJwt, jsonResponse } from './helpers.js';

const BASE_URL = 'https://api.tenant.appmixer.cloud';

async function connectedClient(tools = 'integrations,admin') {
    const config = loadConfig({ APPMIXER_BASE_URL: BASE_URL, APPMIXER_ACCESS_TOKEN: futureJwt(), TOOLS: tools });
    const app = createAppmixerServer(config, () => {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([app.server.connect(serverTransport), client.connect(clientTransport)]);
    return client;
}

const text = (result: unknown) => ((result as { content: { text: string }[] }).content)[0].text;
const json = (result: unknown) => JSON.parse(text(result));

describe('mergeHubSettings', () => {
    it('adds and removes emails case-insensitively and keeps other settings', () => {
        const current = { theme: 'dark', sharing: { allowedEmails: ['A@x.com', 'b@x.com'], other: 1 } };

        const next = mergeHubSettings(current, { allow_emails: ['a@X.com', 'c@x.com'], disallow_emails: ['B@X.COM'] });

        expect(next).toEqual({ theme: 'dark', sharing: { allowedEmails: ['A@x.com', 'c@x.com'], other: 1 } });
        expect(current.sharing.allowedEmails).toHaveLength(2);
    });

    it('sets and removes top-level keys', () => {
        expect(mergeHubSettings({ a: 1, b: 2 }, { set: { a: null, c: 3 } })).toEqual({ b: 2, c: 3 });
    });
});

describe('hub and quota tools', () => {

    const fetchMock = vi.fn();
    beforeEach(() => {
        vi.stubGlobal('fetch', fetchMock);
        fetchMock.mockReset();
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('set_hub_settings saves the whole merged object and shows before and after', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ id: 'default', settings: { theme: 'dark' } }))
            .mockResolvedValueOnce(jsonResponse({ id: 'default', settings: { theme: 'dark', sharing: { allowedEmails: ['a@x.com'] } } }));
        const client = await connectedClient();

        const result = json(await client.callTool({ name: 'set_hub_settings', arguments: { allow_emails: ['a@x.com'] } }));

        const [url, init] = fetchMock.mock.calls[1];
        expect(url).toBe(`${BASE_URL}/automation-hub/settings`);
        expect(init.method).toBe('POST');
        expect(JSON.parse(init.body)).toEqual({ settings: { theme: 'dark', sharing: { allowedEmails: ['a@x.com'] } } });
        expect(result).toMatchObject({ changed: true, before: { theme: 'dark' } });
        expect(result.after.shareLogin).toContain('1 email');
    });

    it('set_hub_settings writes nothing when nothing changes', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ id: 'default', settings: { sharing: { allowedEmails: ['a@x.com'] } } }));
        const client = await connectedClient();

        const result = json(await client.callTool({ name: 'set_hub_settings', arguments: { allow_emails: ['A@x.com'] } }));

        expect(result.changed).toBe(false);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('get_hub_analytics notes a tenant without templates', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ metrics: {}, lists: { popularTemplates: [], activeTemplates: [] } }));
        const client = await connectedClient('integrations');

        const result = json(await client.callTool({ name: 'get_hub_analytics', arguments: {} }));

        expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/automation-hub/analytics`);
        expect(result.note).toContain('No published');
    });

    it('lists quota managers and shows one with its decoded source', async () => {
        const source = 'module.exports = { rules: [{ limit: 100, window: 60000 }] };';
        const managers = [
            { name: 'appmixer.slack.quota', source: Buffer.from(source).toString('base64'), isCustom: true, defaultSource: Buffer.from('x;').toString('base64') },
            { name: 'appmixer.google.quota', source: 'module.exports = {};', isCustom: false }
        ];
        fetchMock
            .mockResolvedValueOnce(jsonResponse(managers))
            .mockResolvedValueOnce(jsonResponse(managers));
        const client = await connectedClient();

        const list = json(await client.callTool({ name: 'list_quota_managers', arguments: {} }));
        const one = json(await client.callTool({ name: 'list_quota_managers', arguments: { name: 'appmixer.slack.quota' } }));

        expect(list).toEqual({
            total: 2,
            customized: [{ name: 'appmixer.slack.quota', customized: true, differsFromDefault: true, sourceLines: 1 }],
            names: ['appmixer.google.quota', 'appmixer.slack.quota']
        });
        expect(new URL(fetchMock.mock.calls[1][0]).searchParams.get('manager')).toBe('appmixer.slack.quota');
        expect(one.source).toBe(source);
    });

    it('keeps plain source as it is', () => {
        expect(quotaSource('module.exports = {};')).toBe('module.exports = {};');
        expect(describeQuotaManager({ name: 'n', source: 'a\nb', isCustom: false })).toEqual({ name: 'n', customized: false, sourceLines: 2 });
    });
});
