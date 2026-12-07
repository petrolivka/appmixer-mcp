// Live E2E for the admin toolset (TOOLS=admin) as a tenant administrator:
// - reads: users, groups, ACL, tenant settings, connector configurations,
//   with secret values never shown;
// - a throwaway user's life (create -> update -> delete);
// - a throwaway group's life, including switch_context into it, a store the
//   group owns making delete_user_group refuse, and the cleanup;
// - a probe tenant setting and a probe connector configuration (set -> read
//   -> delete), and the refusals of secret-looking values;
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

/**
 * Empty and delete a group: core gives a group a default store as soon as
 * anyone works in it, and refuses to delete a group that owns anything.
 */
const deleteGroup = async (groupId, adminId) => {
    await call('add_group_members', { group_id: groupId, user_ids: [adminId] });
    await call('switch_context', { group_id: groupId });
    try {
        const { stores } = await call('list_stores');
        for (const store of stores) await call('delete_store', { store_id: store.storeId });
    } finally {
        await call('switch_context', {});
    }
    const { groups } = await call('list_user_groups');
    const members = groups.find(g => g.id === groupId)?.members ?? [];
    for (const member of members) {
        await call('remove_group_member', { group_id: groupId, user_id: typeof member === 'string' ? member : member.id });
    }
    await call('delete_user_group', { group_id: groupId });
};

const stamp = Date.now();
let failure;
try {
    const { tools } = await client.listTools();
    const names = new Set(tools.map(tool => tool.name));
    for (const name of ['list_users', 'create_user_group', 'get_acl', 'update_acl', 'set_tenant_setting',
        'set_connector_config', 'switch_context']) {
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
        await deleteGroup(old.id, me.id);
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
    cleanup.push(() => groupDeleted || deleteGroup(groupId, me.id));

    await call('add_group_members', { group_id: groupId, user_ids: [me.id, userId] });
    const listedGroups = await call('list_user_groups');
    const listedGroup = listedGroups.groups.find(g => (g.id ?? g._id) === groupId);
    assert(listedGroup, `group not listed: ${JSON.stringify(listedGroups).slice(0, 500)}`);
    console.log(`-- group as listed: ${JSON.stringify(listedGroup).slice(0, 300)}`);

    // Act in the group's space: a store there makes the group own data.
    const context = await call('get_context');
    assert(context.groups.some(g => g.groupId === groupId), `group not offered by get_context: ${JSON.stringify(context)}`);
    cleanup.push(() => call('switch_context', {}));
    const inGroup = await call('switch_context', { group_id: groupId });
    assert(inGroup.current.type === 'group' && inGroup.current.groupId === groupId,
        `switch_context: ${JSON.stringify(inGroup)}`);
    const { storeId } = await call('create_store', { name: `mcp-e2e-${stamp}` });
    assert(storeId, 'create_store in the group returned no storeId');
    let storeDeleted = false;
    cleanup.push(async () => {
        if (storeDeleted) return;
        await call('switch_context', { group_id: groupId });
        await call('delete_store', { store_id: storeId });
    });
    const back = await call('switch_context', {});
    assert(back.current.type === 'personal', `switch back: ${JSON.stringify(back)}`);
    const { stores: personalStores } = await call('list_stores');
    assert(!personalStores.some(store => store.storeId === storeId), 'the group\'s store shows in the personal space');

    await refused('delete_user_group', { group_id: groupId });

    // Core also gave the group a default store; deleteGroup removes every store of the group.
    await deleteGroup(groupId, me.id);
    storeDeleted = true;
    groupDeleted = true;
    const groupsAfter = await call('list_user_groups');
    assert(!groupsAfter.groups.some(g => (g.id ?? g._id) === groupId), 'group still listed after delete');

    await call('delete_user', { user_id: userId });
    userDeleted = true;
    const usersAfter = await call('list_users', { search: `mcp-e2e-${stamp}` });
    assert(!usersAfter.users.some(user => user.id === userId), 'user still listed after delete_user');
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
