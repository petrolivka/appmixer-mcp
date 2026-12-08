import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createAppmixerServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { describeAudit, describeTransfer, summarizeComponentUsage } from '../src/tools/operations.js';
import { futureJwt, jsonResponse } from './helpers.js';

const BASE_URL = 'https://api.tenant.appmixer.cloud';
const U1 = '6b16e5b09dfd71551fc93601';
const U2 = '6b16eb60d3e2ce4cb1775056';

async function connectedClient(tools = 'admin') {
    const config = loadConfig({ APPMIXER_BASE_URL: BASE_URL, APPMIXER_ACCESS_TOKEN: futureJwt(), TOOLS: tools });
    const app = createAppmixerServer(config, () => {});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await Promise.all([app.server.connect(serverTransport), client.connect(clientTransport)]);
    return client;
}

const text = (result: unknown) => ((result as { content: { text: string }[] }).content)[0].text;
const json = (result: unknown) => JSON.parse(text(result));

describe('operations helpers', () => {

    it('sums component usage per type', () => {
        expect(summarizeComponentUsage([
            { componentType: 'appmixer.slack.list.SendChannelMessage', flowId: 'f1', userId: 'u1', stage: 'running' },
            { componentType: 'appmixer.slack.list.SendChannelMessage', flowId: 'f1', userId: 'u1', stage: 'running' },
            { componentType: 'appmixer.slack.list.SendChannelMessage', flowId: 'f2', userId: 'u2', stage: 'stopped' },
            { value1: 'appmixer.utils.timers.Scheduler', value2: 'stopped', flowId: 'f2', userId: 'u2' }
        ])).toEqual([
            { componentType: 'appmixer.slack.list.SendChannelMessage', uses: 3, flows: 2, runningFlows: 1, users: 2 },
            { componentType: 'appmixer.utils.timers.Scheduler', uses: 1, flows: 1, runningFlows: 0, users: 1 }
        ]);
    });

    it('says a failed transfer released the source and how to go on', () => {
        const failed = describeTransfer('t1', {
            status: 'failed',
            err: 'Failed to transfer stores: Read preference in a transaction must be primary, not: primaryPreferred'
        });
        expect(failed).toMatchObject({ status: 'failed', sourceBlocked: false });
        expect(failed.next).toContain('same target');
        expect(failed.next).toContain('known Appmixer core 6.6 defect');
        expect(describeTransfer('t1', { status: 'failed', err: 'other' }).next).not.toContain('6.6');
        expect(describeTransfer('t1', { status: 'completed' })).toMatchObject({ sourceBlocked: true });
    });

    it('keeps an audit record short unless the diff is asked for', () => {
        const audit = {
            _id: 'a1', created: '2026-12-07', eventType: 'update', status: 'success',
            user: { id: U1, username: 'admin' }, flowId: 'f1', flowName: 'Flow',
            diff: { huge: 'x'.repeat(1000) }, flatDiff: { 'flow.a.config': 1, name: 2 }
        };
        expect(describeAudit(audit, false)).toMatchObject({
            id: 'a1', user: 'admin', userId: U1, changed: ['flow.a.config', 'name'], diff: undefined
        });
        expect(describeAudit(audit, true).diff).toEqual({ 'flow.a.config': 1, name: 2 });
    });
});

describe('operations tools', () => {

    const fetchMock = vi.fn();
    beforeEach(() => {
        vi.stubGlobal('fetch', fetchMock);
        fetchMock.mockReset();
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('transfer_resources sends one source and one target and reports the task', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ ticket: 't1' }, 202))
            .mockResolvedValueOnce(jsonResponse({ status: 'completed', stepsDone: 14, stepsTotal: 14 }));
        const client = await connectedClient();

        const result = json(await client.callTool({
            name: 'transfer_resources', arguments: { from_user_id: U1, to_group_id: U2, wait_seconds: 0 }
        }));

        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe(`${BASE_URL}/resources/transfer`);
        expect(init.method).toBe('PUT');
        expect(JSON.parse(init.body)).toEqual({ sourceUserId: U1, targetGroupId: U2 });
        expect(fetchMock.mock.calls[1][0]).toBe(`${BASE_URL}/system/tasks/status/t1`);
        expect(result).toMatchObject({ ticket: 't1', status: 'completed', progress: '14/14', sourceBlocked: true });
    });

    it('transfer_resources refuses an ambiguous source without calling core', async () => {
        const client = await connectedClient();

        const result = await client.callTool({
            name: 'transfer_resources', arguments: { from_user_id: U1, from_group_id: U2, to_user_id: U2 }
        });

        expect(result.isError).toBe(true);
        expect(text(result)).toContain('exactly one');
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('get_system_health trims the slow queue and adds drain status', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({
                inputQueue: { messageCount: 0 },
                slowQueue: { count: 30, top: Array.from({ length: 30 }, (_, i) => ({ flowId: `f${i}` })) }
            }))
            .mockResolvedValueOnce(jsonResponse({ drainMode: false, drained: false }));
        const client = await connectedClient();

        const result = json(await client.callTool({ name: 'get_system_health', arguments: {} }));

        expect(result.slowQueue.count).toBe(30);
        expect(result.slowQueue.top).toHaveLength(10);
        expect(result.drain).toEqual({ drainMode: false, drained: false });
        expect(result.storage).toBeUndefined();
    });

    it('list_audits passes filters and reads the total from the content range', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse({
            data: [{ _id: 'a1', eventType: 'delete', user: { id: U1, username: 'admin' } }],
            contentRange: '0-0/42'
        }));
        const client = await connectedClient();

        const result = json(await client.callTool({
            name: 'list_audits', arguments: { event_type: 'delete', flow_id: 'f1', page_size: 1 }
        }));

        const url = new URL(fetchMock.mock.calls[0][0]);
        expect(url.pathname).toBe('/system/audits');
        expect(Object.fromEntries(url.searchParams)).toEqual({
            eventType: 'delete', flowId: 'f1', page: '1', size: '1', sort: '-created'
        });
        expect(result).toMatchObject({ total: 42, returned: 1, audits: [{ id: 'a1', user: 'admin' }] });
    });

    it('stop_module_flows accepts the colon form of a module', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ ticket: 't2' }))
            .mockResolvedValueOnce(jsonResponse({ status: 'in_progress', stepsDone: 1, stepsTotal: 4 }));
        const client = await connectedClient();

        const result = json(await client.callTool({
            name: 'stop_module_flows', arguments: { module: 'appmixer:slack', wait_seconds: 0 }
        }));

        expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/system/stop-flows/appmixer.slack`);
        expect(result).toMatchObject({ module: 'appmixer.slack', status: 'in_progress', next: expect.stringContaining('get_admin_task') });
    });

    it('get_usage_report starts a report and shows the largest rows when it is done', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ ticket: 't3' }))
            .mockResolvedValueOnce(jsonResponse({
                status: 'completed', state: 'completed',
                summary: { totalUsers: 3, usersViolatingLimits: 1 },
                reports: [
                    { _id: 'x', ticket: 't3', userId: 'u1', totalMB: 3, violatesLimit: true, byCollection: { big: 1 } },
                    { _id: 'y', ticket: 't3', userId: 'u2', totalMB: 2 },
                    { _id: 'z', ticket: 't3', userId: 'u3', totalMB: 1 }
                ]
            }));
        const client = await connectedClient();

        const result = json(await client.callTool({
            name: 'get_usage_report', arguments: { kind: 'storage', limit: 2, wait_seconds: 0 }
        }));

        expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/system/storage-usage-report`);
        expect(fetchMock.mock.calls[1][0]).toBe(`${BASE_URL}/system/storage-usage-report/t3`);
        expect(result).toMatchObject({
            ticket: 't3', status: 'completed', totalRows: 3,
            violating: [{ userId: 'u1', totalMB: 3, violatesLimit: true }],
            largestFirst: [{ userId: 'u1', totalMB: 3 }, { userId: 'u2', totalMB: 2 }]
        });
        expect(result.largestFirst[0].byCollection).toBeUndefined();
    });

    it('get_component_usage filters by component and running flows', async () => {
        fetchMock.mockResolvedValueOnce(jsonResponse([
            { componentType: 'appmixer.slack.list.SendChannelMessage', flowId: 'f1', userId: 'u1', stage: 'running' }
        ]));
        const client = await connectedClient();

        const result = json(await client.callTool({
            name: 'get_component_usage', arguments: { component: 'appmixer:slack', running_only: true }
        }));

        const url = new URL(fetchMock.mock.calls[0][0]);
        expect(url.pathname).toBe('/stats/component-usage');
        expect(url.searchParams.get('componentType')).toBe('appmixer.slack');
        expect(url.searchParams.get('stage')).toBe('running');
        expect(result.usage[0]).toMatchObject({ uses: 1, runningFlows: 1 });
    });

    it('get_copilot_usage groups by scope and explains a tenant without telemetry', async () => {
        fetchMock
            .mockResolvedValueOnce(jsonResponse({ rows: [], total: 0 }))
            .mockResolvedValueOnce(jsonResponse({ error: 'Telemetry not available.' }, 503));
        const client = await connectedClient();

        await client.callTool({ name: 'get_copilot_usage', arguments: { group_by: 'scope', from: '2026-12-01' } });
        const failed = await client.callTool({ name: 'get_copilot_usage', arguments: {} });

        const url = new URL(fetchMock.mock.calls[0][0]);
        expect(url.pathname).toBe('/system-plugins/copilot/usage');
        expect(url.searchParams.get('groupBy')).toBe('scope');
        expect(url.searchParams.get('from')).toBe('2026-12-01');
        expect(failed.isError).toBe(true);
        expect(text(failed)).toContain('not available');
    });

    it('operations tools are not in the default toolsets', async () => {
        const client = await connectedClient('api,mcpgateway');

        const { tools } = await client.listTools();

        expect(tools.some(tool => tool.name === 'transfer_resources')).toBe(false);
    });
});
