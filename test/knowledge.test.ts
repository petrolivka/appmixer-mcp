import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAppmixerServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { describeHit } from '../src/tools/knowledge.js';
import { futureJwt, jsonResponse } from './helpers.js';

const BASE_URL = 'https://api.tenant.appmixer.cloud';
const KB = `${BASE_URL}/system-plugins/knowledgebases`;

async function connectedClient(tools = 'knowledge,admin') {
    const config = loadConfig({ APPMIXER_BASE_URL: BASE_URL, APPMIXER_ACCESS_TOKEN: futureJwt(), TOOLS: tools });
    const app = createAppmixerServer(config, () => {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([app.server.connect(serverTransport), client.connect(clientTransport)]);
    return client;
}

const text = (result: unknown) => ((result as { content: { text: string }[] }).content)[0].text;
const json = (result: unknown) => JSON.parse(text(result));

describe('knowledge tools', () => {

    const fetchMock = vi.fn();
    beforeEach(() => {
        vi.stubGlobal('fetch', fetchMock);
        fetchMock.mockReset();
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('lists knowledge bases with the total from X-Total-Count', async () => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([{ knowledgebaseId: 'k1', name: 'Docs' }]),
            { headers: { 'Content-Type': 'application/json', 'X-Total-Count': '7' } }));
        const client = await connectedClient();

        const result = json(await client.callTool({ name: 'list_knowledge_bases', arguments: { limit: 1 } }));

        expect(fetchMock.mock.calls[0][0]).toBe(`${KB}?limit=1&offset=0`);
        expect(result).toMatchObject({ total: 7, returned: 1, knowledgeBases: [{ knowledgebaseId: 'k1' }] });
    });

    it('ingests text content as a multipart upload with its source', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ stored: 3, replaced: 1, source: 'pricing', messages: [] }));
        const client = await connectedClient();

        const result = json(await client.callTool({
            name: 'ingest_knowledge',
            arguments: { knowledge_base_id: 'k1', filename: 'pricing.md', content: '# Pricing\nPro costs 10.', source: 'pricing' }
        }));

        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe(`${KB}/k1/ingest`);
        expect(init.method).toBe('POST');
        const form = init.body as FormData;
        expect(form.get('source')).toBe('pricing');
        const file = form.get('file') as File;
        expect(file.name).toBe('pricing.md');
        expect(await file.text()).toBe('# Pricing\nPro costs 10.');
        expect(result).toMatchObject({ knowledgeBaseId: 'k1', stored: 3, replaced: 1 });
    });

    it('ingests a file from Appmixer file storage under its name', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ filename: 'handbook.pdf' }))
            .mockResolvedValueOnce(new Response(new Uint8Array([37, 80, 68, 70])))
            .mockResolvedValueOnce(jsonResponse({ stored: 12, replaced: 0, source: 'handbook.pdf' }));
        const client = await connectedClient();

        await client.callTool({ name: 'ingest_knowledge', arguments: { knowledge_base_id: 'k1', file_id: 'f1' } });

        const form = fetchMock.mock.calls[2][1].body as FormData;
        expect((form.get('file') as File).name).toBe('handbook.pdf');
        expect(form.get('source')).toBeNull();
    });

    it('refuses ingest without exactly one content', async () => {
        const client = await connectedClient();

        const result = await client.callTool({
            name: 'ingest_knowledge', arguments: { knowledge_base_id: 'k1', content: 'x', file_id: 'f1' }
        });

        expect(result.isError).toBe(true);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('searches and shortens long chunks', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({
            results: [{ score: 0.8, source: 'pricing', text: 'x'.repeat(5000), embedding: [0.1] }]
        }));
        const client = await connectedClient();

        const result = json(await client.callTool({
            name: 'search_knowledge', arguments: { knowledge_base_id: 'k1', query: 'How much is Pro?', top_k: 3 }
        }));

        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ input: 'How much is Pro?', topK: 3 });
        expect(result.results[0].embedding).toBeUndefined();
        expect(result.results[0].text.length).toBeLessThan(2_100);
    });

    it('tells a missing plugin from an unknown knowledge base', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ statusCode: 404, error: 'Not Found', message: 'Not Found' }, 404))
            .mockResolvedValueOnce(jsonResponse({ statusCode: 404, message: 'Knowledgebase not found.' }, 404));
        const client = await connectedClient();

        const missing = await client.callTool({ name: 'list_knowledge_bases', arguments: {} });
        const unknown = await client.callTool({ name: 'list_knowledge_bases', arguments: { knowledge_base_id: 'nope' } });

        expect(text(missing)).toContain('core 6.6');
        expect(text(unknown)).toContain('No such knowledge base');
    });

    it('drops vectors from a hit', () => {
        expect(describeHit({ score: 1, source: 's', vector: [1], ingestionId: 'i' })).toEqual({ score: 1, source: 's' });
    });

    it('is not in the default toolsets', async () => {
        const client = await connectedClient('api,mcpgateway');

        const { tools } = await client.listTools();

        expect(tools.some(tool => tool.name === 'search_knowledge')).toBe(false);
    });
});

describe('get_tenant_telemetry', () => {

    const fetchMock = vi.fn();
    beforeEach(() => {
        vi.stubGlobal('fetch', fetchMock);
        fetchMock.mockReset();
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('always sends a range for messages and a limit only for ranked groupings', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ groupBy: 'user', stats: [] }))
            .mockResolvedValueOnce(jsonResponse({ stats: [] }));
        const client = await connectedClient();

        await client.callTool({ name: 'get_tenant_telemetry', arguments: { view: 'messages', group_by: 'user', limit: 5 } });
        const month = json(await client.callTool({ name: 'get_tenant_telemetry', arguments: { view: 'messages' } }));

        const byUser = new URL(fetchMock.mock.calls[0][0]);
        expect(byUser.pathname).toBe('/telemetry/messages');
        expect(byUser.searchParams.get('groupBy')).toBe('user');
        expect(byUser.searchParams.get('limit')).toBe('5');
        expect(byUser.searchParams.get('from')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        const byMonth = new URL(fetchMock.mock.calls[1][0]);
        expect(byMonth.searchParams.get('limit')).toBeNull();
        expect(byMonth.searchParams.get('to')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(month.note).toBeUndefined();
    });

    it('says when core groups by month only', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ stats: [] }));
        const client = await connectedClient();

        const result = json(await client.callTool({ name: 'get_tenant_telemetry', arguments: { view: 'messages', group_by: 'day' } }));

        expect(result.note).toContain('month only');
    });

    it('counts the component types of each app unless one app is asked for', async () => {
        const body = { stats: [{ date: '2026-12', apps: [
            { app: 'appmixer.utils', components: ['a', 'b', 'c'] },
            { app: 'appmixer.slack', components: ['s'] }
        ] }] };
        fetchMock
            .mockResolvedValueOnce(jsonResponse(body))
            .mockResolvedValueOnce(jsonResponse(body));
        const client = await connectedClient();

        const all = json(await client.callTool({ name: 'get_tenant_telemetry', arguments: { view: 'apps' } }));
        const one = json(await client.callTool({ name: 'get_tenant_telemetry', arguments: { view: 'apps', app: 'appmixer.slack' } }));

        expect(all.stats[0]).toMatchObject({ appCount: 2, apps: [{ app: 'appmixer.utils', componentsCount: 3 }, { app: 'appmixer.slack', componentsCount: 1 }] });
        expect(all.stats[0].apps[0].components).toBeUndefined();
        expect(one.stats[0].apps).toEqual([{ app: 'appmixer.slack', components: ['s'] }]);
    });

    it('explains a view an older core does not have', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'Not Found' }, 404));
        const client = await connectedClient();

        const result = await client.callTool({ name: 'get_tenant_telemetry', arguments: { view: 'summary' } });

        expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/telemetry/summary`);
        expect(text(result)).toContain('core 6.6');
    });
});
