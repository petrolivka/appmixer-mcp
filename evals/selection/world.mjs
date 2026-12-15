// The made-up tenant the tool-selection eval runs against: a handful of flows (one of
// them failing), accounts, a store, files, users and groups, a knowledge base. Prompts
// in cases.json refer to these names, so keep them in step. Nothing here is real.

export const ME = { id: '64f0000000000000000000e1', username: 'eval@example.com', email: 'eval@example.com', scope: ['user', 'admin'] };

const at = minutesAgo => new Date(Date.UTC(2026, 11, 14, 9, 0) - minutesAgo * 60_000).toISOString();

export const FLOWS = [
    {
        flowId: 'f-gmail-slack', name: 'Gmail receipts to Slack', stage: 'running', userId: ME.id, type: 'flow',
        mtime: at(600), btime: at(5000),
        flow: {
            gmail: { type: 'appmixer.google.gmail.NewEmail', label: 'New receipt email', source: {}, config: {} },
            slack: { type: 'appmixer.slack.list.SendDirectMessage', label: 'Notify Matous', source: { in: { gmail: ['out'] } }, config: {} }
        }
    },
    {
        flowId: 'f-health', name: 'Daily health check', stage: 'stopped', userId: ME.id, type: 'flow',
        mtime: at(9000), btime: at(20000),
        flow: {
            schedule: { type: 'appmixer.utils.timers.Scheduler', label: 'Every day 9:00', source: {}, config: {} },
            get: { type: 'appmixer.utils.http.Get', label: 'GET /health', source: { in: { schedule: ['out'] } }, config: {} }
        }
    },
    {
        flowId: 'f-leads', name: 'Website leads to HubSpot', stage: 'running', userId: ME.id, type: 'flow',
        mtime: at(3000), btime: at(30000),
        flow: {
            webhook: { type: 'appmixer.utils.http.WebhookTrigger', label: 'Lead form', source: {}, config: {} },
            hubspot: { type: 'appmixer.hubspot.crm.CreateContact', label: 'Create contact', source: { in: { webhook: ['out'] } }, config: {} },
            store: { type: 'appmixer.utils.storage.Set', label: 'Remember lead', source: { in: { webhook: ['out'] } }, config: {} }
        }
    },
    {
        flowId: 'f-sf-template', name: 'Salesforce to Sheets sync', stage: 'stopped', userId: ME.id, type: 'integration-template',
        mtime: at(4000), btime: at(50000),
        flow: { trig: { type: 'appmixer.salesforce.crm.NewRecord', label: 'New record', source: {}, config: {} } }
    },
    {
        flowId: 'f-sf-draft', name: 'Salesforce to Sheets sync', stage: 'stopped', userId: ME.id, type: 'integration-draft',
        mtime: at(1000), btime: at(50000),
        flow: { trig: { type: 'appmixer.salesforce.crm.NewRecord', label: 'New record', source: {}, config: {} } }
    },
    {
        flowId: 'f-sf-instance-1', name: 'Salesforce to Sheets sync (ACME)', stage: 'running', userId: '64f0000000000000000000e2',
        // Core links an instance to its template by templateId (update) and originFlowId (delete, Hub analytics).
        type: 'integration-instance', templateId: 'f-sf-template', originFlowId: 'f-sf-template', mtime: at(3000), btime: at(40000), flow: {}
    }
];

export const ACCOUNTS = [
    {
        accountId: 'acc-slack', service: 'appmixer:slack', displayName: 'Appmixer QA workspace', name: 'U09 - Appmixer QA',
        // A connector that keeps a token in its profile (Slack does): it must never reach the answer.
        profileInfo: { id: 'U09 - Appmixer QA', botToken: 'fake-bot-token-0000' }
    },
    { accountId: 'acc-gmail', service: 'appmixer:google', displayName: 'eval@example.com (Google)', name: 'eval@example.com', profileInfo: { email: 'eval@example.com' } },
    { accountId: 'acc-hubspot', service: 'appmixer:hubspot', displayName: 'HubSpot sandbox', name: 'sandbox', profileInfo: { portalId: 123 } }
];

export const STORES = [{ storeId: 'st-leads', name: 'Leads', userId: ME.id }, { storeId: 'st-cache', name: 'Cache', userId: ME.id }];

export const RECORDS = {
    'st-leads': [
        { key: 'jana@example.com', value: { name: 'Jana Novak', company: 'ACME', score: 72 }, storeId: 'st-leads', updatedAt: at(100) },
        { key: 'petr@example.com', value: { name: 'Petr Svoboda', company: 'Globex', score: 31 }, storeId: 'st-leads', updatedAt: at(400) }
    ],
    'st-cache': []
};

export const FILES = [
    { fileId: 'file-report', filename: 'q4-report.csv', length: 42, contentType: 'text/csv', uploadDate: at(200), metadata: { userId: ME.id } }
];
export const FILE_CONTENT = { 'file-report': 'region,revenue\nEU,1200\nUS,3400\n' };

export const USERS = [
    ME,
    { id: '64f0000000000000000000e2', username: 'jana@example.com', email: 'jana@example.com', scope: ['user'] },
    { id: '64f0000000000000000000e3', username: 'leaver@example.com', email: 'leaver@example.com', scope: ['user'] }
];

export const GROUPS = [{ id: 'g-support', name: 'Support team', members: [{ userId: '64f0000000000000000000e2', role: 'member' }] }];

export const KNOWLEDGE_BASES = [{ knowledgebaseId: 'kb-handbook', name: 'Product handbook', description: 'Pricing and support policies', documentCount: 3, embeddingCount: 41 }];

const error = (id, minutes, correlationId, componentId, componentType, err) => ({
    _index: 'logstash-2026.12.14', _id: id, flowId: 'f-gmail-slack', userId: ME.id, gridTimestamp: at(minutes),
    severity: 'error', correlationId, componentId, componentType, portType: 'in', port: 'in', err
});
const info = (id, minutes, correlationId, componentId, componentType, msg, flowId = 'f-gmail-slack') => ({
    _index: 'logstash-2026.12.14', _id: id, flowId, userId: ME.id, gridTimestamp: at(minutes),
    severity: 'info', correlationId, componentId, componentType, portType: 'out', port: 'out', msg
});

export const LOGS = [
    error('log-err-1', 30, 'run-3', 'slack', 'appmixer.slack.list.SendDirectMessage', '{"message":"token not found"}'),
    info('log-3', 31, 'run-3', 'gmail', 'appmixer.google.gmail.NewEmail', '{"subject":"Your receipt #12345"}'),
    error('log-err-0', 90, 'run-2', 'slack', 'appmixer.slack.list.SendDirectMessage', '{"message":"token not found"}'),
    info('log-2', 91, 'run-2', 'gmail', 'appmixer.google.gmail.NewEmail', '{"subject":"Your receipt #12344"}'),
    info('log-1b', 600, 'run-1', 'slack', 'appmixer.slack.list.SendDirectMessage', '{"ok":true}'),
    info('log-1', 601, 'run-1', 'gmail', 'appmixer.google.gmail.NewEmail', '{"subject":"Your receipt #12300"}'),
    info('log-lead', 50, 'run-l1', 'hubspot', 'appmixer.hubspot.crm.CreateContact', '{"id":"501"}', 'f-leads')
];

export const UNPROCESSED = [{
    messageId: 'um-1', flowId: 'f-gmail-slack', componentId: 'slack', correlationId: 'run-3', created: at(30),
    err: '{"message":"token not found"}', messages: { in: [{ content: { text: 'New receipt' } }] }
}];

export const APPS = [
    { name: 'appmixer.slack', label: 'Slack' }, { name: 'appmixer.google.gmail', label: 'Gmail' },
    { name: 'appmixer.hubspot', label: 'HubSpot' }, { name: 'appmixer.salesforce', label: 'Salesforce' },
    { name: 'appmixer.utils.http', label: 'HTTP' }
];

export const CONNECTOR_CONFIGS = [
    { serviceId: 'appmixer:slack', clientId: 'slack-client-id', clientSecret: 'very-secret' },
    { serviceId: 'appmixer:hubspot', clientId: 'hubspot-client-id', clientSecret: 'very-secret' }
];
