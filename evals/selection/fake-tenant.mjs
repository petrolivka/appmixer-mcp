// A fake Appmixer tenant for the tool-selection eval: answers the API routes the MCP
// server calls from the made-up world in world.mjs. Writes succeed without changing
// anything, so a run can never harm real data and every run sees the same tenant.
// Unknown routes answer [] (GET) or {} and are recorded, so gaps show up in the report.
import { createServer } from 'node:http';
import * as W from './world.mjs';

const json = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
};
const notFound = (res, what) => json(res, 404, { statusCode: 404, error: 'Not Found', message: `${what} not found.` });

function flowFilter(filter) {
    const rules = String(filter || '').split(',').filter(Boolean).map(rule => rule.split(':'));
    return flow => rules.every(([key, value]) => String(flow[key]) === value);
}

/** Routes: [method, regex, handler(match, url, body) => [status, body]]. */
const ROUTES = [
    ['GET', /^\/$/, () => [200, { name: 'Appmixer', version: '6.6.0', tenantId: 'eval', studioUrl: 'https://studio.eval.example' }]],
    ['GET', /^\/user$/, () => [200, W.ME]],
    ['GET', /^\/auth\/available-contexts$/, () => [200, [{ type: 'user', id: W.ME.id }, ...W.GROUPS.map(g => ({ type: 'group', id: g.id, name: g.name }))]]],
    ['GET', /^\/system-plugins\/copilot\/enabled$/, () => [200, { enabled: true }]],

    // Flows
    ['GET', /^\/flows$/, (_m, url) => {
        const pattern = (url.searchParams.get('pattern') || '').toLowerCase();
        const filter = url.searchParams.get('filter');
        return [200, W.FLOWS
            .filter(f => !pattern || f.name.toLowerCase().includes(pattern))
            .filter(filter ? flowFilter(filter) : f => f.type === 'flow')
            .map(({ flow: _flow, ...rest }) => rest)];
    }],
    ['GET', /^\/flows\/([^/]+)$/, m => {
        const flow = W.FLOWS.find(f => f.flowId === m[1]);
        return flow ? [200, flow] : [404, { message: 'Flow not found.' }];
    }],
    ['GET', /^\/flows\/([^/]+)\/validate$/, () => [200, { errors: [] }]],
    ['GET', /^\/flows\/([^/]+)\/coordinator$/, m => [200, { flowId: m[1], stage: W.FLOWS.find(f => f.flowId === m[1])?.stage, components: {} }]],
    ['GET', /^\/flows\/([^/]+)\/versions$/, m => [200, { totalCount: 2, items: [
        { versionId: 'v-2', flowId: m[1], created: '2026-12-13T10:00:00Z', label: 'before Slack change' },
        { versionId: 'v-1', flowId: m[1], created: '2026-12-01T10:00:00Z' }
    ] }]],
    ['GET', /^\/flows\/([^/]+)\/versions\/(v-[12])$/, m => [200, { versionId: m[2], flowId: m[1], created: '2026-12-01T10:00:00Z', flow: W.FLOWS.find(f => f.flowId === m[1])?.flow ?? {} }]],
    ['GET', /^\/accounts\/flow\/([^/]+)$/, m => [200, m[1] === 'f-gmail-slack'
        ? [{ componentId: 'gmail', accounts: [W.ACCOUNTS[1]] }, { componentId: 'slack', accounts: [W.ACCOUNTS[0]] }] : []]],
    ['GET', /^\/triggers\/([^/]+)\/url$/, () => [200, { url: 'https://api.eval.example/flows/f-leads/components/webhook' }]],

    // Logs and runs
    ['GET', /^\/logs$/, (_m, url) => {
        const flowId = url.searchParams.get('flowId');
        const query = url.searchParams.get('query') || '';
        let hits = W.LOGS.filter(log => !flowId || log.flowId === flowId);
        if (/severity:error/.test(query)) hits = hits.filter(log => log.severity === 'error');
        const correlation = /correlationId:"?([\w-]+)/.exec(query);
        if (correlation) hits = hits.filter(log => log.correlationId === correlation[1]);
        const id = /_id:"?([\w-]+)/.exec(query);
        if (id) hits = hits.filter(log => log._id === id[1]);
        return [200, { hits, total: hits.length }];
    }],
    ['GET', /^\/logs\/([^/]+)\/([^/]+)$/, m => {
        const log = W.LOGS.find(l => l._index === m[1] && l._id === m[2]);
        return log ? [200, { _index: log._index, _id: log._id, _source: log }] : [404, { message: 'Log not found.' }];
    }],
    ['GET', /^\/unprocessed-messages$/, () => [200, W.UNPROCESSED]],
    ['GET', /^\/unprocessed-messages\/([^/]+)$/, m => {
        const message = W.UNPROCESSED.find(u => u.messageId === m[1]);
        return message ? [200, message] : [404, { message: 'Not found.' }];
    }],
    ['GET', /^\/telemetry$/, () => [200, { messagesCount: 1840, runningFlows: 2, usedApps: ['appmixer.slack', 'appmixer.google.gmail', 'appmixer.hubspot'] }]],
    ['GET', /^\/telemetry\/flows\/([^/]+)$/, () => [200, { totalCount: 412, totalSize: 893211 }]],
    ['GET', /^\/quota\/storage$/, () => [200, { used: 12_000_000, limit: 100_000_000 }]],
    ['GET', /^\/quota\/flows$/, () => [200, { running: 2, limit: 10 }]],

    // Accounts
    ['GET', /^\/accounts$/, () => [200, W.ACCOUNTS]],
    ['GET', /^\/accounts\/([^/]+)\/flows$/, m => [200, m[1] === 'acc-slack' ? [{ flowId: 'f-gmail-slack', name: 'Gmail receipts to Slack' }] : []]],
    ['POST', /^\/flows\/([^/]+)(\/versions\/[^/]+)?\/clone$/, () => [200, { cloneId: 'f-clone-1' }]],
    ['POST', /^\/accounts\/([^/]+)\/test$/, () => [200, { ok: true }]],
    ['GET', /^\/user-service-config$/, () => [200, [{ serviceId: 'appmixer:google', configName: 'test oauth mcp', clientId: 'google-client-id', clientSecret: 'hidden-by-core' }]]],

    // Data
    ['GET', /^\/stores$/, () => [200, W.STORES]],
    ['GET', /^\/store\/count$/, (_m, url) => [200, { count: (W.RECORDS[url.searchParams.get('storeId')] || []).length }]],
    ['GET', /^\/store$/, (_m, url) => [200, W.RECORDS[url.searchParams.get('storeId')] || []]],
    ['GET', /^\/files$/, () => [200, W.FILES]],
    ['GET', /^\/files\/count$/, () => [200, { count: W.FILES.length }]],
    ['GET', /^\/files\/metadata\/([^/]+)$/, m => {
        const file = W.FILES.find(f => f.fileId === m[1]);
        return file ? [200, file] : [404, { message: 'File not found.' }];
    }],
    ['GET', /^\/files\/([^/]+)$/, m => W.FILE_CONTENT[m[1]] !== undefined ? [200, W.FILE_CONTENT[m[1]], 'text/csv'] : [404, { message: 'File not found.' }]],
    ['GET', /^\/url-aliases$/, () => [200, [{ aliasId: 'al-1', alias: 'lead-form', flowId: 'f-leads', componentId: 'webhook' }]]],

    // Catalogue
    ['GET', /^\/apps$/, () => [200, W.APPS]],

    // Knowledge
    ['GET', /^\/system-plugins\/knowledgebases$/, () => [200, W.KNOWLEDGE_BASES, undefined, { 'X-Total-Count': String(W.KNOWLEDGE_BASES.length) }]],
    ['GET', /^\/system-plugins\/knowledgebases\/([^/]+)$/, m => {
        const kb = W.KNOWLEDGE_BASES.find(k => k.knowledgebaseId === m[1]);
        return kb ? [200, kb] : [404, { message: 'Knowledgebase not found.' }];
    }],
    ['POST', /^\/system-plugins\/knowledgebases\/([^/]+)\/retrieve$/, () => [200, { results: [{ score: 0.82, source: 'pricing.md', text: 'The Pro plan costs 49 euros per month.' }] }]],

    // Admin
    ['GET', /^\/users$/, () => [200, W.USERS]],
    ['GET', /^\/users\/count$/, () => [200, { count: W.USERS.length }]],
    ['GET', /^\/user-groups$/, () => [200, W.GROUPS]],
    ['GET', /^\/service-config$/, () => [200, W.CONNECTOR_CONFIGS]],
    ['GET', /^\/service-config\/(.+)$/, m => {
        const config = W.CONNECTOR_CONFIGS.find(c => c.serviceId === decodeURIComponent(m[1]).replace(/\./g, ':'));
        return config ? [200, config] : [404, { message: 'Service config not found.' }];
    }],
    ['GET', /^\/config$/, () => [200, [{ key: 'WEBHOOK_FLOW_TIMEOUT', value: '30000' }]]],
    ['GET', /^\/acl\/(\w+)$/, () => [200, [{ role: 'admin', resource: '*', action: ['*:*'], attributes: ['non-private'] }, { role: 'user', resource: 'flows', action: ['read:own', 'update:own'], attributes: ['non-private'] }]]],
    ['GET', /^\/system\/health$/, () => [200, { status: 'ok', inputQueue: { size: 3 }, circuitBreaker: { state: 'closed' } }]],
    ['GET', /^\/system\/drain-status$/, () => [200, { draining: false }]],
    ['GET', /^\/system\/audits$/, () => [200, { data: [{ created: '2026-12-13T15:00:00Z', username: 'jana@example.com', eventType: 'delete', resource: 'flow', flowId: 'f-old', status: 'success' }], contentRange: 'items 0-0/1' }]],
    ['GET', /^\/telemetry\/summary$/, () => [200, { users: { count: 3 }, flows: { count: 6, running: 3 } }]],
    ['GET', /^\/telemetry\/messages$/, () => [200, { stats: [{ date: '2026-12', count: 1840 }] }]],
    ['GET', /^\/telemetry\/apps$/, () => [200, { stats: [{ date: '2026-12', apps: [{ app: 'appmixer.slack', components: ['a'] }] }] }]],
    ['GET', /^\/stats\/component-usage$/, () => [200, [{ value1: 'appmixer.slack.list.SendDirectMessage', value2: 'running', flowId: 'f-gmail-slack', userId: W.ME.id }]]],
    ['GET', /^\/automation-hub\/settings$/, () => [200, { id: 'default', settings: { sharing: { allowedEmails: ['partner@example.com'] } } }]],
    ['GET', /^\/automation-hub\/analytics$/, () => [200, { metrics: { runningInstances: { value: 1 } }, lists: { popularTemplates: [{ flowId: 'f-sf-template', name: 'Salesforce to Sheets sync', value: 1 }] } }]],
    ['GET', /^\/quota$/, () => [200, [{ name: 'appmixer:slack', isCustom: false, source: 'module.exports = {};' }]]],
    // A flow test run: the trigger and the step after it produce one message each.
    ['POST', /^\/flows\/([^/]+)\/test$/, () => [200, [
        'event: test:start\ndata: {"testRunId":"tr-1"}\n\n',
        'event: component:output\ndata: {"componentId":"gmail","port":"out","data":{"subject":"Your receipt #12346"}}\n\n',
        'event: component:output\ndata: {"componentId":"slack","port":"out","data":{"ok":true}}\n\n',
        'event: test:done\ndata: {"testRunId":"tr-1","status":"completed"}\n\n'
    ].join(''), 'text/event-stream']],

    // Background tasks and tickets: every write that starts one finishes at once.
    ['GET', /^\/(system\/tasks|integrations)\/status\/([^/]+)$/, m => [200, { ticket: m[2], status: 'completed', progress: 100 }]],
    ['POST', /^\/auth\/ticket$/, () => [200, { ticket: 'auth-ticket-1' }]],
    ['GET', /^\/auth\/status\/([^/]+)$/, () => [200, { status: 'pending' }]],
    ['GET', /^\/system-plugins\/copilot\/usage$/, () => [200, { items: [] }]]
];

/**
 * Starts the fake tenant on a free port. `requests` lists every call it got;
 * `unknown` the ones no route answered.
 */
export async function startFakeTenant() {
    const requests = [];
    const unknown = [];
    const server = createServer((req, res) => {
        let raw = '';
        req.on('data', chunk => { raw += chunk; });
        req.on('end', () => {
            const url = new URL(req.url, 'http://localhost');
            requests.push(`${req.method} ${url.pathname}${url.search}`);
            for (const [method, pattern, handler] of ROUTES) {
                const match = req.method === method && pattern.exec(url.pathname);
                if (!match) continue;
                const [status, body, contentType, headers] = handler(match, url, raw);
                res.writeHead(status, { 'Content-Type': contentType || 'application/json', ...(headers || {}) });
                res.end(typeof body === 'string' && contentType ? body : JSON.stringify(body));
                return;
            }
            unknown.push(`${req.method} ${url.pathname}`);
            if (req.method === 'GET') return json(res, 200, []);
            if (req.method === 'DELETE') { res.writeHead(204); return res.end(); }
            // A write: pretend it worked; tools that start background tasks get a ticket.
            return json(res, 200, { ticket: 'task-1', id: 'new-1' });
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    return { url: `http://127.0.0.1:${port}`, requests, unknown, close: () => new Promise(resolve => server.close(resolve)) };
}

export { notFound };
