// Live E2E for the admin toolset (TOOLS=admin) as a tenant administrator:
// - reads: users, groups, ACL, tenant settings, connector configurations,
//   with secret values never shown;
// - a throwaway user's life (create -> update -> delete);
// - a throwaway group's life, including switch_context into it, a store the
//   group owns making delete_user_group refuse, and the cleanup;
// - a probe tenant setting and a probe connector configuration (set -> read
//   -> delete), and the refusals of secret-looking values;
// - offboarding: transfer_resources from the group to the admin, after which the
//   group deletes without force;
// - operations read-only (health, audits, component usage, usage reports,
//   Copilot usage) and stop_module_flows on a module no flow uses;
// - update_acl's refusal to leave the admin role without a rule (nothing is
//   written to the ACL);
// - the regular CI user being refused by the admin tools.
// Everything created is deleted in `finally`.
//
// Requires APPMIXER_BASE_URL and APPMIXER_ADMIN_USERNAME/PASSWORD (a user with
// the admin scope); skips itself without them. APPMIXER_USERNAME/PASSWORD
// (the regular user) enable the refusal check.
// Usage: node test/e2e-admin.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const { APPMIXER_BASE_URL, APPMIXER_ADMIN_USERNAME, APPMIXER_ADMIN_PASSWORD } = process.env;
if (!APPMIXER_BASE_URL || !APPMIXER_ADMIN_USERNAME || !APPMIXER_ADMIN_PASSWORD) {
    console.log('APPMIXER_ADMIN_* not configured; skipping the admin E2E.');
    process.exit(0);
}

async function connect(name, env) {
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: ['dist/index.js'],
        env: { ...process.env, ...env },
        stderr: 'inherit'
    });
    const client = new Client({ name, version: '1.0.0' });
    await client.connect(transport);
    return client;
}

const SECRET_KEY = /secret|password|passwd|pwd|token|private|credential|signing|cert|salt|key/i;
const assert = (condition, message) => {
    if (!condition) throw new Error(message);
};

const client = await connect('e2e-admin', {
    APPMIXER_USERNAME: APPMIXER_ADMIN_USERNAME,
    APPMIXER_PASSWORD: APPMIXER_ADMIN_PASSWORD,
    TOOLS: 'admin,data'
});

/** Calls a tool; returns the parsed JSON (or text), or throws on isError. */
const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content?.[0]?.text ?? '';
    if (result.isError) throw new Error(`${name} failed: ${text}`);
    console.log(`-- ${name}: ${text.slice(0, 160).replace(/\n/g, ' ')}`);
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
};
/** Calls a tool that must fail; returns the error text. */
const refused = async (name, args, expected) => {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content?.[0]?.text ?? '';
    assert(result.isError, `${name} should have failed, got: ${text}`);
    assert(!expected || expected.test(text), `${name} failed differently: ${text}`);
    console.log(`-- ${name} refused as expected: ${text.slice(0, 160).replace(/\n/g, ' ')}`);
    return text;
};
/** Cleanup steps run in reverse order; a failing step is reported but does not stop the rest. */
const cleanup = [];
const runCleanup = async () => {
    const failures = [];
    for (const step of cleanup.reverse()) {
        try {
            await step();
        } catch (err) {
            failures.push(err.message);
            console.error(`!! cleanup: ${err.message}`);
        }
    }
    return failures;
};
/** No string value under a secret-looking key may be visible, at any depth. */
const assertMasked = (value, where, key = '') => {
    if (Array.isArray(value)) return value.forEach(item => assertMasked(item, where, key));
    if (value && typeof value === 'object') {
        return Object.entries(value).forEach(([k, item]) => assertMasked(item, where, k));
    }
    if (typeof value === 'string' && SECRET_KEY.test(key) && value !== '' && !/^(true|false|\d{1,9})$/.test(value)) {
        assert(value === '(set, hidden)' || value === '(empty)', `${where}: ${key} is visible`);
    }
};

/** Delete a group and what it owns (a used group always owns a default store and access tokens). */
const deleteGroup = groupId => call('delete_user_group', { group_id: groupId, force: true });

const stamp = Date.now();
let failure;
try {
    const { tools } = await client.listTools();
    const names = new Set(tools.map(tool => tool.name));
    for (const name of ['list_users', 'create_user_group', 'get_acl', 'update_acl', 'set_tenant_setting',
        'set_connector_config', 'switch_context', 'set_hub_settings', 'list_quota_managers']) {
        assert(names.has(name), `${name} not registered with TOOLS=admin`);
    }

    // ---- Reads ------------------------------------------------------------
    const users = await call('list_users', { search: APPMIXER_ADMIN_USERNAME, limit: 5 });
    const me = users.users.find(user => user.username === APPMIXER_ADMIN_USERNAME || user.email === APPMIXER_ADMIN_USERNAME);
    assert(me?.id, `the admin user is not listed: ${JSON.stringify(users)}`);
    assert(me.scope?.includes('admin'), `the admin user has no admin scope: ${JSON.stringify(me)}`);

    const groups = await call('list_user_groups');
    assert(Array.isArray(groups.groups), `list_user_groups: ${JSON.stringify(groups)}`);
    // Leftovers of an earlier run that failed before its cleanup.
    for (const old of groups.groups.filter(g => /^mcp-e2e-\d+$/.test(g.name))) {
        console.log(`-- removing the leftover group ${old.name}`);
        await deleteGroup(old.id);
    }

    const configs = await call('list_connector_configs');
    assert(Array.isArray(configs.configs), `list_connector_configs: ${JSON.stringify(configs).slice(0, 300)}`);
    assertMasked(configs.configs, 'list_connector_configs');

    const settings = await call('list_tenant_settings');
    assert(Array.isArray(settings.settings), `list_tenant_settings: ${JSON.stringify(settings).slice(0, 300)}`);
    for (const setting of settings.settings) assertMasked({ [setting.key]: setting.value }, 'list_tenant_settings');

    for (const type of ['routes', 'components']) {
        const acl = await call('get_acl', { type });
        assert(acl.total > 0 && (Array.isArray(acl.rules) || acl.note), `get_acl ${type}: ${JSON.stringify(acl)}`);
        const admins = await call('get_acl', { type, role: 'admin' });
        assert(admins.rules?.length && admins.rules.every(rule => rule.role === 'admin'),
            `get_acl ${type} role=admin: ${JSON.stringify(admins)}`);
    }

    // ---- ACL: the guard only; nothing is written ----------------------------
    const routes = await call('get_acl', { type: 'routes' });
    const adminRules = routes.rules.filter(rule => rule.role === 'admin')
        .map(rule => ({ role: rule.role, resource: rule.resource }));
    assert(adminRules.length, 'no ACL route rule for the admin role');
    await refused('update_acl', { type: 'routes', remove: adminRules }, /admin role/);
    const routesAfter = await call('get_acl', { type: 'routes' });
    assert(JSON.stringify(routesAfter.rules) === JSON.stringify(routes.rules), 'ACL changed by a refused update');

    // ---- Tenant settings ----------------------------------------------------
    const probeKey = 'MCP_E2E_PROBE';
    cleanup.push(() => call('delete_tenant_setting', { key: probeKey }));
    await call('set_tenant_setting', { key: probeKey, value: `run-${stamp}` });
    const probe = await call('list_tenant_settings', { search: probeKey });
    assert(probe.settings.some(setting => setting.key === probeKey && setting.value === `run-${stamp}`),
        `set_tenant_setting not visible: ${JSON.stringify(probe)}`);
    await refused('set_tenant_setting', { key: 'MCP_E2E_API_TOKEN', value: 'abc' }, /Refused/);
    await refused('set_tenant_setting', { key: probeKey, value: { nested: { clientSecret: 'abc' } } }, /Refused/);
    await call('delete_tenant_setting', { key: probeKey });
    cleanup.pop();
    const probeGone = await call('list_tenant_settings', { search: probeKey });
    assert(!probeGone.settings.some(setting => setting.key === probeKey), 'tenant setting still listed after delete');

    // ---- Connector configuration --------------------------------------------
    const service = 'appmixer.mcpe2e';
    cleanup.push(() => call('delete_connector_config', { service }));
    await call('set_connector_config', { service, values: { baseUrl: 'https://example.com', sandbox: true } });
    await refused('set_connector_config', { service, values: { clientSecret: 'abc' } }, /Refused/);
    const listedConfig = await call('list_connector_configs', { search: 'mcpe2e' });
    assert(listedConfig.count === 1 && listedConfig.configs[0].serviceId === 'appmixer:mcpe2e'
        && listedConfig.configs[0].values.baseUrl === 'https://example.com'
        && listedConfig.configs[0].values.sandbox === true
        && listedConfig.configs[0].values.clientSecret === undefined,
    `set_connector_config not visible: ${JSON.stringify(listedConfig)}`);
    const config = await call('get_connector_config', { service });
    assert(config.serviceId === 'appmixer:mcpe2e' && config.values.baseUrl === 'https://example.com',
        `get_connector_config: ${JSON.stringify(config)}`);
    await call('delete_connector_config', { service });
    cleanup.pop();
    const configGone = await call('list_connector_configs', { search: 'mcpe2e' });
    assert(configGone.count === 0, `connector configuration still listed after delete: ${JSON.stringify(configGone)}`);

    // ---- A throwaway user ---------------------------------------------------
    const email = `mcp-e2e-${stamp}@example.com`;
    const created = await call('create_user', { email, scope: ['user'] });
    const userId = created.user?.id;
    assert(userId, `create_user returned no id: ${JSON.stringify(created)}`);
    assert(!JSON.stringify(created).includes('token'), 'create_user leaked a token');
    console.log(`-- password email: ${created.passwordEmail}`);
    let userDeleted = false;
    cleanup.push(() => userDeleted || call('delete_user', { user_id: userId }));

    const renamed = await call('update_user', { user_id: userId, username: `mcp-e2e-${stamp}` });
    assert(renamed.username === `mcp-e2e-${stamp}`, `update_user: ${JSON.stringify(renamed)}`);
    const found = await call('list_users', { search: `mcp-e2e-${stamp}` });
    assert(found.users.some(user => user.id === userId && user.email === email),
        `new user not listed: ${JSON.stringify(found)}`);
    await refused('update_user', { user_id: userId }, /Nothing to change/);

    // ---- A throwaway group, with the admin inside it -------------------------
    const group = await call('create_user_group', { name: `mcp-e2e-${stamp}` });
    const groupId = group.id ?? group._id ?? group.groupId;
    assert(groupId, `create_user_group returned no id: ${JSON.stringify(group)}`);
    let groupDeleted = false;
    cleanup.push(() => groupDeleted || deleteGroup(groupId));

    await call('add_group_members', { group_id: groupId, user_ids: [me.id, userId] });
    const listedGroups = await call('list_user_groups');
    const listedGroup = listedGroups.groups.find(g => (g.id ?? g._id) === groupId);
    assert(listedGroup, `group not listed: ${JSON.stringify(listedGroups).slice(0, 500)}`);
    console.log(`-- group as listed: ${JSON.stringify(listedGroup).slice(0, 300)}`);

    // Act in the group's space: a store there makes the group own data. A forced group delete removes it.
    const context = await call('get_context');
    assert(context.groups.some(g => g.groupId === groupId), `group not offered by get_context: ${JSON.stringify(context)}`);
    cleanup.push(() => call('switch_context', {}));
    const inGroup = await call('switch_context', { group_id: groupId });
    assert(inGroup.current.type === 'group' && inGroup.current.groupId === groupId,
        `switch_context: ${JSON.stringify(inGroup)}`);
    const { storeId } = await call('create_store', { name: `mcp-e2e-${stamp}` });
    assert(storeId, 'create_store in the group returned no storeId');
    const back = await call('switch_context', {});
    assert(back.current.type === 'personal', `switch back: ${JSON.stringify(back)}`);
    const { stores: personalStores } = await call('list_stores');
    assert(!personalStores.some(store => store.storeId === storeId), 'the group\'s store shows in the personal space');

    await refused('delete_user_group', { group_id: groupId }, /still owned/);

    // Offboarding: transfer_resources moves what the group owns (the store, the default store
    // and the tokens a context switch left) to the admin, and blocks the group's user.
    const transfer = await call('transfer_resources', { from_group_id: groupId, to_user_id: me.id, wait_seconds: 60 });
    // Known core 6.6 defect: moving data stores runs in a transaction that reads with the
    // deployment's read preference (primaryPreferred), which Mongo refuses. Core then unblocks the
    // source. Until core is fixed, check that outcome and fall back to a forced group delete.
    const coreTransferBug = transfer.status === 'failed'
        && /Read preference in a transaction must be primary/.test(transfer.error ?? '');
    if (coreTransferBug) {
        console.log('-- transfer_resources hit the known core 6.6 read-preference defect; checking the fallback');
        assert(transfer.sourceBlocked === false && /same target/.test(transfer.next ?? ''),
            `failed transfer not explained: ${JSON.stringify(transfer)}`);
        await call('remove_group_member', { group_id: groupId, user_id: userId });
        await deleteGroup(groupId);
    } else {
        assert(transfer.status === 'completed' && transfer.sourceBlocked, `transfer_resources: ${JSON.stringify(transfer)}`);
        const { stores: afterTransfer } = await call('list_stores');
        const moved = afterTransfer.filter(store => !personalStores.some(p => p.storeId === store.storeId));
        cleanup.push(async () => {
            for (const store of moved) await call('delete_store', { store_id: store.storeId }).catch(() => undefined);
        });
        assert(moved.some(store => store.storeId === storeId), `the group's store did not move: ${JSON.stringify(afterTransfer)}`);
        for (const store of moved) await call('delete_store', { store_id: store.storeId });
        moved.length = 0;
        await refused('transfer_resources', { from_group_id: groupId, to_user_id: me.id }, /already in progress or has been completed/);
        // The group owns nothing now, so it deletes without force.
        await call('remove_group_member', { group_id: groupId, user_id: userId });
        await call('delete_user_group', { group_id: groupId });
    }
    groupDeleted = true;
    const groupsAfter = await call('list_user_groups');
    assert(!groupsAfter.groups.some(g => (g.id ?? g._id) === groupId), 'group still listed after delete');

    await call('delete_user', { user_id: userId });
    userDeleted = true;
    // Core deletes a user in the background (the result carries a ticket): wait for it.
    let gone = false;
    for (let i = 0; i < 15 && !gone; i++) {
        if (i) await new Promise(resolve => setTimeout(resolve, 2000));
        const usersAfter = await call('list_users', { search: `mcp-e2e-${stamp}` });
        gone = !usersAfter.users.some(user => user.id === userId);
    }
    assert(gone, 'user still listed 30 s after delete_user');

    // ---- Operations (read-only, plus stopping a module nothing uses) ---------
    const health = await call('get_system_health', { include_storage: true });
    assert(health.inputQueue && health.storage?.collections, `get_system_health: ${JSON.stringify(health).slice(0, 300)}`);
    const audits = await call('list_audits', { page_size: 5 });
    assert(audits.total > 0 && audits.audits.length > 0 && audits.audits[0].created,
        `list_audits: ${JSON.stringify(audits).slice(0, 300)}`);
    const deletes = await call('list_audits', { event_type: 'delete', page_size: 5 });
    assert(deletes.audits.every(audit => audit.eventType === 'delete'), 'list_audits event_type filter not applied');
    const usage = await call('get_component_usage', { component: 'appmixer.utils', limit: 5 });
    assert(Array.isArray(usage.usage) && usage.usage.every(row => row.componentType.startsWith('appmixer.utils')),
        `get_component_usage: ${JSON.stringify(usage)}`);
    for (const kind of ['storage', 'flow_limits']) {
        const report = await call('get_usage_report', { kind, wait_seconds: 60 });
        assert(['completed', 'in_progress'].includes(report.status), `get_usage_report ${kind}: ${JSON.stringify(report).slice(0, 300)}`);
    }
    const copilot = await client.callTool({ name: 'get_copilot_usage', arguments: { group_by: 'scope' } });
    console.log(`-- get_copilot_usage: ${copilot.content[0].text.slice(0, 200).replace(/\n/g, ' ')}`);
    assert(!copilot.isError || /not available/.test(copilot.content[0].text), 'get_copilot_usage failed');
    const summary = await call('get_tenant_telemetry', { view: 'summary' });
    assert(summary.users?.count > 0 && summary.flows, `telemetry summary: ${JSON.stringify(summary)}`);
    const byUser = await call('get_tenant_telemetry', { view: 'messages', group_by: 'user', limit: 3 });
    assert(byUser.groupBy === 'user' && Array.isArray(byUser.stats) && byUser.stats.length <= 3,
        `telemetry messages by user: ${JSON.stringify(byUser).slice(0, 300)}`);
    const byMonth = await call('get_tenant_telemetry', { view: 'messages' });
    assert(Array.isArray(byMonth.stats), `telemetry messages by month: ${JSON.stringify(byMonth).slice(0, 300)}`);
    const apps = await call('get_tenant_telemetry', { view: 'apps' });
    assert(Array.isArray(apps.stats), `telemetry apps: ${JSON.stringify(apps).slice(0, 300)}`);
    const utils = await call('get_tenant_telemetry', { view: 'apps', app: 'appmixer.utils' });
    assert(utils.stats.every(month => month.apps.every(entry => entry.app === 'appmixer.utils')),
        `telemetry apps for one app: ${JSON.stringify(utils).slice(0, 300)}`);

    // ---- Automation Hub settings and quotas -------------------------------
    const hubEmail = `mcp-e2e-${stamp}@example.com`;
    const allowed = settings => settings.sharing?.allowedEmails ?? [];
    const hubBefore = await call('get_hub_settings');
    assert(hubBefore.settings && hubBefore.shareLogin, `get_hub_settings: ${JSON.stringify(hubBefore)}`);
    cleanup.push(() => call('set_hub_settings', { disallow_emails: [hubEmail] }));
    const hubAdded = await call('set_hub_settings', { allow_emails: [hubEmail] });
    assert(hubAdded.changed && allowed(hubAdded.after.settings).includes(hubEmail),
        `set_hub_settings allow: ${JSON.stringify(hubAdded)}`);
    const hubRemoved = await call('set_hub_settings', { disallow_emails: [hubEmail.toUpperCase()] });
    assert(!allowed(hubRemoved.after.settings).includes(hubEmail)
        && JSON.stringify(allowed(hubRemoved.after.settings)) === JSON.stringify(allowed(hubBefore.settings)),
        `set_hub_settings disallow did not restore the list: ${JSON.stringify(hubRemoved)}`);
    const quotas = await call('list_quota_managers');
    assert(quotas.total === quotas.managers.length, `list_quota_managers: ${JSON.stringify(quotas).slice(0, 300)}`);
    if (quotas.total) {
        const first = await call('list_quota_managers', { name: quotas.managers[0].name });
        assert(first.source?.length > 0, `list_quota_managers one: ${JSON.stringify(first).slice(0, 300)}`);
    }

    const stopped = await call('stop_module_flows', { module: `appmixer.mcpe2e${stamp}`, wait_seconds: 30 });
    assert(stopped.status === 'completed', `stop_module_flows on an unused module: ${JSON.stringify(stopped)}`);
} catch (err) {
    failure = err;
}
const cleanupFailures = await runCleanup();
await client.close();
if (failure) throw failure;
assert(!cleanupFailures.length, `cleanup failed: ${cleanupFailures.join('; ')}`);

// ---- A regular user is refused ----------------------------------------------
if (process.env.APPMIXER_USERNAME && process.env.APPMIXER_PASSWORD) {
    const regular = await connect('e2e-admin-regular', { TOOLS: 'admin' });
    const result = await regular.callTool({ name: 'list_users', arguments: {} });
    const text = result.content?.[0]?.text ?? '';
    assert(result.isError && /admin scope/.test(text), `a regular user was not refused: ${text}`);
    console.log(`-- regular user refused: ${text}`);
    await regular.close();
    const byDefault = await connect('e2e-admin-default', { TOOLS: 'api,mcpgateway' });
    const { tools } = await byDefault.listTools();
    assert(!tools.some(tool => tool.name === 'list_users'), 'admin tools are on by default');
    await byDefault.close();
} else {
    console.log('-- regular user credentials not set; refusal check skipped');
}

console.log('E2E ADMIN OK');
process.exit(0);
