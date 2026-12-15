// The eval user's world on the real tenant: what every scenario starts from.
// ensureWorld() makes the tenant match it again (idempotent), so a scenario that
// changes something is followed by a reset, and an interrupted run heals itself.
// Everything is named "MCP Eval …" and lives in the eval user's personal space,
// or in the "MCP Eval" group's shared space; nothing else is touched. The integration
// (draft, template, instances) is made through the flows API the way Studio publishes it.
import { randomUUID } from 'node:crypto';

const PREFIX = 'MCP Eval';
export const NAMES = {
    failing: `${PREFIX} – Order sync`,
    greeting: `${PREFIX} – Greeting`,
    old: `${PREFIX} – Old experiment`,
    teamFlow: `${PREFIX} – Team report`,
    integration: `${PREFIX} – Lead capture`,
    store: `${PREFIX} leads`,
    kb: `${PREFIX} handbook`,
    group: 'MCP Eval',
    staffGroup: 'MCP Eval Staff',
    filePrefix: 'mcp-eval-'
};
export const FAILING_ERROR = 'Price list for region EU-7 is missing';
export const FAILING_EVENT = 'mcp-eval-order';
/** Orders the failing flow could not process; each stays parked as an unprocessed message. */
export const STUCK_ORDERS = ['A-1001', 'A-1002', 'A-1003'];
export const LEADS = {
    'jana@example.com': { name: 'Jana Dvořák', city: 'Prague' },
    'petr@example.com': { name: 'Petr Malý', city: 'Prague' },
    'anna@example.com': { name: 'Anna Horák', city: 'Brno' },
    'tom@example.com': { name: 'Tom Černý', city: 'Prague' }
};
export const INTEGRATION_EVENT = 'mcp-eval-lead';
/** Instances users activated from the integration's template: one running, one stopped. */
export const INSTANCE_STAGES = ['running', 'stopped'];
/** Tenant settings the admin scenarios read and change; every MCP_EVAL_ key not here is removed. */
export const SETTING_PREFIX = 'MCP_EVAL_';
export const SETTINGS = { MCP_EVAL_GREETING: 'hello-from-eval', MCP_EVAL_LEGACY_MODE: 'v1' };
/** A connector whose tenant configuration holds a client secret (read-only in the scenarios). */
export const SECRET_CONNECTOR = 'appmixer:jira';
const HANDBOOK = `# Customer handbook

## Refunds
Customers can ask for a refund within 45 days of purchase. Refunds go back to the original payment method.

## Support hours
Support answers on weekdays from 8:00 to 16:00 CET.
`;

const onAppEvent = (event, example) => ({
    type: 'appmixer.utils.appevents.OnAppEvent',
    label: 'On app event',
    source: {},
    config: { properties: { event, eventDataExample: JSON.stringify(example) } },
    x: 100, y: 200
});

/** A step that maps the trigger's `data.name` into a "greeting" variable. */
function greetingFlow(event) {
    const trigger = randomUUID(), step = randomUUID(), modifier = randomUUID();
    return {
        [trigger]: onAppEvent(event, { name: 'Jana' }),
        [step]: {
            type: 'appmixer.utils.controls.SetVariable',
            label: 'Make greeting',
            source: { in: { [trigger]: ['out'] } },
            config: {
                transform: {
                    in: {
                        [trigger]: {
                            out: {
                                type: 'json2new',
                                modifiers: { variables: { [modifier]: { variable: `$.${trigger}.out.data.name`, functions: [] } } },
                                lambda: { variables: { ADD: [{ name: 'greeting', type: 'text', text: `Hello {{{${modifier}}}}` }] } }
                            }
                        }
                    }
                }
            },
            x: 300, y: 200
        }
    };
}

/** Fails on every message with FAILING_ERROR, like a step whose configuration is broken. */
function failingFlow() {
    const trigger = randomUUID(), step = randomUUID();
    return {
        [trigger]: onAppEvent(FAILING_EVENT, { orderId: 'A-1001', region: 'EU-7' }),
        [step]: {
            type: 'appmixer.utils.controls.CodeBlock',
            label: 'Price order',
            source: { in: { [trigger]: ['out'] } },
            config: {
                transform: {
                    in: {
                        [trigger]: {
                            out: { type: 'json2new', lambda: { code: `throw new Error('${FAILING_ERROR}')` } }
                        }
                    }
                }
            },
            x: 300, y: 200
        }
    };
}

// `marker` is text the saved flow must still contain; a flow a scenario changed (copilot-change
// rewrites the greeting) is made again.
const SPACE_FLOWS = {
    personal: [
        { name: NAMES.failing, make: failingFlow, stage: 'running', marker: FAILING_ERROR },
        { name: NAMES.greeting, make: () => greetingFlow('mcp-eval-greet'), stage: 'stopped', marker: 'Hello {{{' },
        { name: NAMES.old, make: () => greetingFlow('mcp-eval-old'), stage: 'stopped', marker: 'Hello {{{' }
    ],
    group: [
        { name: NAMES.teamFlow, make: () => greetingFlow('mcp-eval-team'), stage: 'stopped', marker: 'Hello {{{' }
    ]
};

const idOf = item => item.id ?? item._id ?? item.knowledgebaseId;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const isIntegration = flow => String(flow.type ?? '').startsWith('integration-');

/** The eval user's ordinary flows named "MCP Eval …" (integration flows are kept apart). */
export async function findFlows(client, pattern = PREFIX) {
    const flows = await client.getFlows({ pattern, limit: 100 });
    return flows.filter(flow => String(flow.name).startsWith(PREFIX) && !isIntegration(flow));
}

/** The integration's draft, template and instances, by kind. */
export async function findIntegration(client) {
    const flows = (await client.getFlows({ pattern: NAMES.integration, limit: 100 }))
        .filter(flow => flow.name === NAMES.integration && isIntegration(flow));
    const of = type => flows.filter(flow => flow.type === `integration-${type}`);
    return { all: flows, drafts: of('draft'), templates: of('template'), instances: of('instance') };
}

/**
 * An integration as Studio leaves it after publishing, and two users' activations: a draft,
 * a template whose originFlowId is the draft, and instances whose templateId is the template.
 * Anything else is deleted and made again.
 */
async function ensureIntegration(client, log) {
    const found = await findIntegration(client);
    const [draft] = found.drafts, [template] = found.templates;
    const stages = found.instances.map(instance => instance.stage).sort();
    const intact = found.drafts.length === 1 && found.templates.length === 1 &&
        template.originFlowId === draft.flowId &&
        found.instances.every(instance => instance.templateId === template.flowId) &&
        JSON.stringify(stages) === JSON.stringify([...INSTANCE_STAGES].sort());
    if (intact) {
        return { draftId: draft.flowId, templateId: template.flowId, instanceIds: found.instances.map(i => i.flowId) };
    }
    for (const flow of found.all) {
        if (flow.stage === 'running') await client.commandFlow(flow.flowId, 'stop');
        await client.deleteFlow(flow.flowId);
    }
    const create = body => client.request('/flows', {
        method: 'POST',
        body: { name: NAMES.integration, flow: greetingFlow(INTEGRATION_EVENT), ...body }
    });
    const { flowId: draftId } = await create({ type: 'integration-draft' });
    const { flowId: templateId } = await create({ type: 'integration-template', originFlowId: draftId });
    const instanceIds = [];
    for (const stage of INSTANCE_STAGES) {
        const { flowId } = await create({ type: 'integration-instance', templateId });
        if (stage === 'running') await client.commandFlow(flowId, 'start');
        instanceIds.push(flowId);
    }
    log(`made integration "${NAMES.integration}" again (draft, template, ${INSTANCE_STAGES.length} instances)`);
    return { draftId, templateId, instanceIds };
}

async function ensureFlows(client, wanted, log) {
    const ids = {};
    const existing = await findFlows(client);
    for (const flow of existing) {
        const w = wanted.find(item => item.name === flow.name);
        const changed = w && !ids[flow.name] &&
            !JSON.stringify((await client.getFlow(flow.flowId)).flow ?? {}).includes(w.marker);
        if (!w || ids[flow.name] || changed) {
            if (flow.stage === 'running') await client.commandFlow(flow.flowId, 'stop');
            await client.deleteFlow(flow.flowId);
            log(`deleted flow "${flow.name}"${changed ? ' (its content changed)' : ''}`);
        } else {
            ids[flow.name] = flow.flowId;
        }
    }
    for (const w of wanted) {
        if (!ids[w.name]) {
            const created = await client.request('/flows', { method: 'POST', body: { name: w.name, flow: w.make() } });
            ids[w.name] = created.flowId;
            log(`created flow "${w.name}"`);
        }
        const flow = await client.getFlow(ids[w.name]);
        if (flow.stage !== w.stage) {
            await client.commandFlow(ids[w.name], w.stage === 'running' ? 'start' : 'stop');
            log(`${w.stage === 'running' ? 'started' : 'stopped'} "${w.name}"`);
        }
    }
    return ids;
}

/**
 * The failing flow must have failed on exactly the STUCK_ORDERS, each parked once as an
 * unprocessed message (core parks a message after its retries run out).
 */
async function ensureStuckOrders(client, flowId, log) {
    const parked = async () => {
        const messages = await client.getUnprocessedMessages({ flowId, limit: 100 });
        return messages.map(message => ({
            id: message.messageId,
            order: JSON.stringify(message.messages ?? {}).match(/"orderId":"([^"]+)"/)?.[1]
        }));
    };
    const seen = new Set();
    for (const { id, order } of await parked()) {
        if (!STUCK_ORDERS.includes(order) || seen.has(order)) {
            await client.deleteUnprocessedMessage(id);
            log(`deleted unprocessed message for ${order ?? 'an unknown order'}`);
        } else {
            seen.add(order);
        }
    }
    const missing = STUCK_ORDERS.filter(order => !seen.has(order));
    if (!missing.length) return;
    for (const orderId of missing) await client.sendAppEvent(FAILING_EVENT, { orderId, region: 'EU-7' });
    log(`sent orders ${missing.join(', ')} to the failing flow`);
    for (let i = 0; i < 60; i++) {
        await sleep(3000);
        const orders = new Set((await parked()).map(message => message.order));
        if (STUCK_ORDERS.every(order => orders.has(order))) return;
    }
    throw new Error(`"${NAMES.failing}" did not park orders ${missing.join(', ')} within three minutes.`);
}

async function ensureStore(client, log) {
    let store = (await client.listStores()).find(s => s.name === NAMES.store);
    if (!store) {
        store = { storeId: (await client.createStore(NAMES.store)).storeId };
        log(`created store "${NAMES.store}"`);
    }
    const records = await client.getStoreRecords(store.storeId, { limit: 100 });
    for (const record of records) {
        if (!LEADS[record.key]) {
            await client.deleteStoreRecord(store.storeId, record.key);
            log(`deleted record ${record.key}`);
        }
    }
    for (const [key, value] of Object.entries(LEADS)) {
        const have = records.find(record => record.key === key);
        if (JSON.stringify(have?.value) === JSON.stringify(value)) continue;
        // Core's record write only creates.
        if (have) await client.deleteStoreRecord(store.storeId, key);
        await client.setStoreRecord(store.storeId, key, value);
        if (have) log(`restored record ${key}`);
    }
    return store.storeId;
}

async function ensureKnowledgeBase(client, log) {
    const { items } = await client.listKnowledgebases(100, 0);
    let kb = items.find(item => item.name === NAMES.kb);
    if (!kb) {
        kb = await client.createKnowledgebase({ name: NAMES.kb, description: 'Customer handbook for the MCP evals.' });
        await client.ingestKnowledgebase(idOf(kb), 'handbook.md', Buffer.from(HANDBOOK), 'handbook');
        log(`created and filled knowledge base "${NAMES.kb}"`);
    }
    return idOf(kb);
}

async function ensureNoEvalFiles(client, log) {
    const { files } = await client.listFiles({ limit: 100 });
    for (const file of files) {
        const name = String(file.filename ?? file.name ?? '');
        if (name.startsWith(NAMES.filePrefix)) {
            await client.deleteFile(file.fileId ?? file.id);
            log(`deleted file ${name}`);
        }
    }
}

/**
 * Make the tenant match the world. `client` acts in the personal space, `groupClient`
 * (a second client of the same user) is switched into the MCP Eval group.
 */
export async function ensureWorld(client, groupClient, log = () => {}) {
    const flows = await ensureFlows(client, SPACE_FLOWS.personal, log);
    await ensureStuckOrders(client, flows[NAMES.failing], log);
    // Versions the save-version scenario labelled; others (autosaves) stay.
    const { items: versions = [] } = await client.listFlowVersions(flows[NAMES.greeting], { limit: 100 });
    for (const version of versions.filter(v => /eva/i.test(String(v.label ?? '')))) {
        await client.deleteFlowVersion(flows[NAMES.greeting], version.versionId);
        log(`deleted version "${version.label}"`);
    }
    const storeId = await ensureStore(client, log);
    const kbId = await ensureKnowledgeBase(client, log);
    await ensureNoEvalFiles(client, log);
    const integration = await ensureIntegration(client, log);

    const group = (await groupClient.getAvailableContexts()).find(g => g.name === NAMES.group);
    if (!group) throw new Error(`The eval user is not a member of the "${NAMES.group}" group.`);
    await groupClient.switchContext(group.id);
    const groupFlows = await ensureFlows(groupClient, SPACE_FLOWS.group, message => log(`[group] ${message}`));
    const me = await client.getCurrentUser();
    const evalUser = { id: me.id ?? me._id, username: me.username ?? me.email };
    return { flows, groupFlows, storeId, kbId, integration, groupId: group.id, evalUser };
}

/**
 * The admin user's part of the world (tenant-wide, so kept to things named for the evals):
 * the group "MCP Eval Staff" whose only member is the admin user, and the MCP_EVAL_ tenant
 * settings in SETTINGS.
 */
export async function ensureAdminWorld(adminClient, evalUserId, log = () => {}) {
    const admin = await adminClient.getCurrentUser();
    const adminId = admin.id ?? admin._id;
    let staff = (await adminClient.listUserGroups()).find(g => g.name === NAMES.staffGroup);
    if (!staff) {
        staff = await adminClient.createUserGroup(NAMES.staffGroup);
        log(`created group "${NAMES.staffGroup}"`);
    }
    const members = staff.members ?? [];
    if (!members.includes(adminId)) await adminClient.addUserGroupMembers(staff.id, [adminId]);
    for (const member of members.filter(id => id !== adminId)) {
        await adminClient.removeUserGroupMember(staff.id, member);
        log(`removed ${member === evalUserId ? 'the eval user' : member} from "${NAMES.staffGroup}"`);
    }
    const settings = await adminClient.listTenantSettings();
    for (const { key, value } of settings.filter(item => item.key.startsWith(SETTING_PREFIX))) {
        if (!(key in SETTINGS)) {
            await adminClient.deleteTenantSetting(key);
            log(`deleted tenant setting ${key}`);
        } else if (value !== SETTINGS[key]) {
            await adminClient.setTenantSetting(key, SETTINGS[key]);
            log(`restored tenant setting ${key}`);
        }
    }
    for (const [key, value] of Object.entries(SETTINGS)) {
        if (!settings.some(item => item.key === key)) {
            await adminClient.setTenantSetting(key, value);
            log(`set tenant setting ${key}`);
        }
    }
    return { adminId, staffGroupId: staff.id };
}
