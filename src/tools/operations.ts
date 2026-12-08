import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AppmixerClient, IntegrationTask, ReportKind } from '../client.js';
import { ApiError } from '../errors.js';
import { currentCallSignal, pause } from '../cancellation.js';
import { safeHandler, textResult, truncate } from '../format.js';

/**
 * Operating the tenant (toolset `admin`; every route needs the admin scope):
 * offboarding a user by transferring what they own, health, the audit log,
 * stopping a module's flows, usage reports, component usage and Copilot
 * spending. Copilot's system prompt is left out on purpose (decided
 * 2026-12-07): core treats that route as internal.
 */

const POLL_INTERVAL_MS = 2_000;

const waitSeconds = z.number().int().min(0).max(60).default(20)
    .describe('How long to wait for the task to finish before returning its ticket.');

const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, 'An Appmixer ID: 24 hexadecimal characters.');

/** Poll a background task until it leaves "in_progress", the wait runs out or the call is cancelled. */
export async function waitFor<T extends IntegrationTask>(fetch: () => Promise<T>, waitMs: number): Promise<T> {
    const deadline = Date.now() + waitMs;
    for (;;) {
        const task = await fetch();
        const state = task.status ?? (task as { state?: string }).state;
        if (state !== 'in_progress' || Date.now() + POLL_INTERVAL_MS > deadline || currentCallSignal()?.aborted) {
            return task;
        }
        await pause(POLL_INTERVAL_MS);
    }
}

export function describeSystemTask(ticket: string, task: IntegrationTask, next: string) {
    return {
        ticket,
        status: task.status ?? 'unknown',
        progress: task.stepsTotal ? `${task.stepsDone ?? 0}/${task.stepsTotal}` : undefined,
        error: task.err,
        next: task.status === 'in_progress' ? next : undefined
    };
}

/** Core 6.6 reads inside a transaction with the deployment's read preference, which Mongo refuses. */
const READ_PREFERENCE_BUG = /Read preference in a transaction must be primary/;

/** A transfer's outcome, with what it means for the source and how to go on. */
export function describeTransfer(ticket: string, task: IntegrationTask) {
    const base = describeSystemTask(ticket, task, 'Still moving; check again with get_admin_task.');
    if (task.status === 'completed') {
        return { ...base, sourceBlocked: true };
    }
    if (task.status === 'in_progress') {
        return { ...base, sourceBlocked: true };
    }
    return {
        ...base,
        sourceBlocked: false,
        next: 'The transfer did not complete. Core unblocked the source; what moved stays moved. ' +
            'Running transfer_resources again with the same target moves the rest.' +
            (READ_PREFERENCE_BUG.test(String(task.err ?? ''))
                ? ' This failure is a known Appmixer core 6.6 defect (data stores are moved in a ' +
                  'transaction that reads with a non-primary read preference): it will fail again ' +
                  'until core is fixed, so report it rather than retrying.'
                : '')
    };
}

/** An audit record without the full before/after documents, which can be very large. */
export function describeAudit(audit: Record<string, unknown>, includeDiff: boolean) {
    const user = (audit.user ?? {}) as Record<string, unknown>;
    const flatDiff = audit.flatDiff as Record<string, unknown> | unknown[] | undefined;
    const changedPaths = Array.isArray(flatDiff)
        ? flatDiff.map(change => (change as { path?: unknown }).path ?? change)
        : flatDiff && typeof flatDiff === 'object' ? Object.keys(flatDiff) : undefined;
    return {
        id: audit.id ?? audit._id,
        created: audit.created,
        eventType: audit.eventType,
        status: audit.status,
        action: audit.action,
        user: user.username ?? user.lowername ?? user.id,
        userId: user.id,
        flowId: audit.flowId,
        flowName: audit.flowName,
        source: audit.source,
        threadId: audit.threadId,
        changed: changedPaths?.slice(0, 20),
        diff: includeDiff ? audit.flatDiff ?? audit.diff : undefined
    };
}

type UsageRow = {
    componentType?: string; stage?: string; value1?: string; value2?: string; flowId?: string; userId?: string;
};

/** A storage report row without the per-collection breakdown, which is large. */
/**
 * Telemetry apps per month, slimmed: core lists every component type of every app, which runs
 * past the result cap on a real tenant. Lists become counts; with `app`, that app keeps its list.
 */
export function summarizeTelemetryApps(result: Record<string, unknown>, app?: string) {
    const stats = Array.isArray(result.stats) ? result.stats as Record<string, unknown>[] : [];
    return {
        ...result,
        stats: stats.map(month => {
            const apps = Array.isArray(month.apps) ? month.apps as Record<string, unknown>[] : [];
            return {
                ...month,
                appCount: apps.length,
                apps: apps
                    .filter(entry => !app || entry.app === app)
                    .map(entry => app ? entry : Object.fromEntries(Object.entries(entry).map(([key, value]) =>
                        Array.isArray(value) ? [`${key}Count`, value.length] : [key, value])))
            };
        })
    };
}

export function describeStorageRow(row: Record<string, unknown>) {
    return {
        userId: row.userId,
        username: row.username,
        email: row.email,
        totalMB: row.totalMB,
        usagePercentage: row.usagePercentage,
        status: row.status,
        violatesLimit: row.violatesLimit,
        isBlocked: row.isBlocked,
        softLimitMB: typeof row.softLimitBytes === 'number' ? Math.round(row.softLimitBytes / 1048576) : undefined,
        hardLimitMB: typeof row.hardLimitBytes === 'number' ? Math.round(row.hardLimitBytes / 1048576) : undefined,
        rule: row.ruleName ?? undefined
    };
}

/** Rows of the component-usage index summed per component type. */
export function summarizeComponentUsage(rows: UsageRow[]) {
    const byType = new Map<string, { flows: Set<string>; users: Set<string>; running: Set<string>; uses: number }>();
    for (const raw of rows) {
        // Core returns the index's stored field names: value1 is the component type, value2 the stage.
        const row = { ...raw, componentType: raw.componentType ?? raw.value1, stage: raw.stage ?? raw.value2 };
        const type = row.componentType ?? '(unknown)';
        const entry = byType.get(type) ?? { flows: new Set(), users: new Set(), running: new Set(), uses: 0 };
        entry.uses++;
        if (row.flowId) entry.flows.add(String(row.flowId));
        if (row.userId) entry.users.add(String(row.userId));
        if (row.stage === 'running' && row.flowId) entry.running.add(String(row.flowId));
        byType.set(type, entry);
    }
    return [...byType.entries()]
        .map(([componentType, entry]) => ({
            componentType,
            uses: entry.uses,
            flows: entry.flows.size,
            runningFlows: entry.running.size,
            users: entry.users.size
        }))
        .sort((a, b) => b.uses - a.uses);
}

/** Quota manager source as text; core may hand it out base64-encoded, as it stores it. */
export function quotaSource(value: unknown): string {
    if (typeof value !== 'string') return '';
    if (/^[A-Za-z0-9+/=\s]+$/.test(value) && value.length % 4 === 0) {
        const decoded = Buffer.from(value, 'base64').toString('utf8');
        if (!decoded.includes('\uFFFD') && /[\s;{}()]/.test(decoded)) return decoded;
    }
    return value;
}

/** One quota manager in a list: its name, whether an admin changed it, and its size. */
export function describeQuotaManager(manager: Record<string, unknown>) {
    const source = quotaSource(manager.source);
    const defaultSource = quotaSource(manager.defaultSource);
    return {
        name: manager.name,
        customized: Boolean(manager.isCustom),
        ...(manager.isCustom && defaultSource ? { differsFromDefault: defaultSource !== source } : {}),
        sourceLines: source ? source.split('\n').length : 0
    };
}

function forbiddenHint(err: unknown): never {
    if (err instanceof ApiError && err.status === 403) {
        throw new Error('The tenant refused: this needs an Appmixer user with the admin scope.');
    }
    throw err;
}

export function registerOperationsTools(server: McpServer, client: AppmixerClient): void {

    const admin = <A>(handler: (args: A) => Promise<ReturnType<typeof textResult>>) =>
        safeHandler<A>(args => handler(args).catch(forbiddenHint));

    // ---- Offboarding --------------------------------------------------------

    server.registerTool('transfer_resources', {
        title: 'Transfer Resources (Offboarding)',
        description: 'Offboard a user or a user group: move EVERYTHING they own (flows with their ' +
            'versions and runs, accounts and account shares, data stores with their records, files, ' +
            'Copilot history, knowledge bases) to another user or group. Flows keep running under ' +
            'the new owner. The source is then BLOCKED for good: a user can no longer sign in and ' +
            'cannot be transferred again. Use it when someone leaves, before delete_user or ' +
            'delete_user_group, to keep their work. Give exactly one source and one target. ' +
            'If it fails, core unblocks the source, what moved stays moved, and running it again ' +
            'with the SAME target moves the rest. Confirm with the user first, naming both sides. ' +
            'Admin only.',
        inputSchema: {
            from_user_id: objectId.optional().describe('The user to offboard (see list_users).'),
            from_group_id: objectId.optional().describe('Or the group to empty (see list_user_groups).'),
            to_user_id: objectId.optional().describe('The user who takes over.'),
            to_group_id: objectId.optional().describe('Or the group that takes over.'),
            wait_seconds: waitSeconds
        },
        annotations: { destructiveHint: true }
    }, admin(async ({ from_user_id, from_group_id, to_user_id, to_group_id, wait_seconds }) => {
        if (Boolean(from_user_id) === Boolean(from_group_id)) {
            throw new Error('Give exactly one of from_user_id and from_group_id.');
        }
        if (Boolean(to_user_id) === Boolean(to_group_id)) {
            throw new Error('Give exactly one of to_user_id and to_group_id.');
        }
        const { ticket } = await client.transferResources({
            sourceUserId: from_user_id,
            sourceGroupId: from_group_id,
            targetUserId: to_user_id,
            targetGroupId: to_group_id
        });
        const task = await waitFor(() => client.getSystemTask(ticket), wait_seconds * 1000);
        return textResult(describeTransfer(ticket, task));
    }));

    server.registerTool('get_admin_task', {
        title: 'Get Admin Task',
        description: 'Check a running transfer_resources or stop_module_flows task by its ticket. Admin only.',
        inputSchema: {
            ticket: z.string().min(1),
            wait_seconds: waitSeconds
        },
        annotations: { readOnlyHint: true }
    }, admin(async ({ ticket, wait_seconds }) => {
        const task = await waitFor(() => client.getSystemTask(ticket), wait_seconds * 1000);
        return textResult(describeSystemTask(ticket, task, 'Still running; check again with get_admin_task.'));
    }));

    // ---- Health and the audit log ---------------------------------------------

    server.registerTool('get_system_health', {
        title: 'Get System Health',
        description: 'Show whether the tenant\'s engine is healthy: the input queue and its circuit ' +
            'breaker, drain mode, the slow queue and the flows that fill it most, storage capacity, ' +
            'and counts of events, listeners and actions. include_storage adds the size of the main ' +
            'database collections. Admin only.',
        inputSchema: {
            include_storage: z.boolean().default(false)
                .describe('Also list database collection sizes.')
        },
        annotations: { readOnlyHint: true }
    }, admin(async ({ include_storage }) => {
        const [health, drain, stats] = await Promise.all([
            client.getSystemHealth(),
            client.getDrainStatus().catch(() => undefined),
            include_storage ? client.getSystemStats() : Promise.resolve(undefined)
        ]);
        const slowQueue = health.slowQueue as { count?: number; top?: unknown[] } | undefined;
        return textResult({
            ...health,
            slowQueue: slowQueue
                ? { count: slowQueue.count, top: slowQueue.top?.slice(0, 10) }
                : undefined,
            drain,
            storage: stats
        });
    }));

    server.registerTool('list_audits', {
        title: 'List Audit Log',
        description: 'Read the tenant\'s audit log of changes to flows and other resources, newest ' +
            'first: who did what, when, and whether it succeeded. Changes Copilot made carry ' +
            'source "copilot". Filter by user, flow, event type, status or a date range. Admin only.',
        inputSchema: {
            username: z.string().optional().describe('Who made the change.'),
            user_id: objectId.optional(),
            flow_id: z.string().optional(),
            event_type: z.enum(['create', 'update', 'delete']).optional(),
            status: z.enum(['success', 'failure']).optional(),
            source: z.enum(['copilot']).optional().describe('Only changes made by Copilot.'),
            date_from: z.string().optional().describe('ISO date or time, e.g. "2026-12-01".'),
            date_to: z.string().optional().describe('ISO date (inclusive, whole day), e.g. "2026-12-07".'),
            page: z.number().int().min(1).default(1),
            page_size: z.number().int().min(1).max(100).default(20),
            include_diff: z.boolean().default(false).describe('Include what changed in detail (large).')
        },
        annotations: { readOnlyHint: true }
    }, admin(async ({ username, user_id, flow_id, event_type, status, source, date_from, date_to, page, page_size, include_diff }) => {
        const result = await client.listAudits({
            username, userId: user_id, flowId: flow_id, eventType: event_type, status, source,
            dateFrom: date_from, dateTo: date_to, page, size: page_size, sort: '-created'
        });
        const total = Number(String(result.contentRange ?? '').split('/')[1]);
        return textResult({
            total: Number.isFinite(total) ? total : undefined,
            page,
            returned: result.data.length,
            audits: result.data.map(audit => describeAudit(audit, include_diff))
        });
    }));

    // ---- Tenant telemetry -----------------------------------------------------

    server.registerTool('get_tenant_telemetry', {
        title: 'Get Tenant Telemetry',
        description: 'How the whole tenant is used. view "summary": users, flows (running too), ' +
            'stores, unprocessed messages and active connectors right now. "messages": messages ' +
            'processed, by month, day, user or flow (top N), optionally for given users or flows. ' +
            '"apps": per month, which connectors are used and by how many flows and users. ' +
            'Admin only.',
        inputSchema: {
            view: z.enum(['summary', 'messages', 'apps']),
            from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
                .describe('YYYY-MM-DD. Default: 30 days ago for messages by day, user or flow; 12 months ago by month; this month for apps.'),
            to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('YYYY-MM-DD; default today.'),
            group_by: z.enum(['month', 'day', 'user', 'flow']).default('month')
                .describe('For messages. day, user and flow cover at most 92 days.'),
            user_id: objectId.optional().describe('For messages: only this user.'),
            flow_id: z.string().optional().describe('For messages: only this flow.'),
            limit: z.number().int().min(1).max(100).default(20).describe('For messages by user or flow: top N.'),
            app: z.string().optional().describe('For apps: only this app (e.g. "appmixer.slack"), with its component types listed.')
        },
        annotations: { readOnlyHint: true }
    }, admin(async ({ view, from, to, group_by, user_id, flow_id, limit, app }) => {
        const today = new Date();
        const day = (date: Date) => date.toISOString().slice(0, 10);
        const daysAgo = (days: number) => day(new Date(today.getTime() - days * 86_400_000));
        try {
            if (view === 'summary') {
                return textResult(await client.getTelemetrySummary());
            }
            if (view === 'apps') {
                return textResult(summarizeTelemetryApps(await client.getTelemetryApps({ from, to }), app));
            }
            // Core 6.5 answers 500 without a range, so one is always sent.
            const result = await client.getTelemetryMessages({
                from: from ?? (group_by === 'month' ? daysAgo(365) : daysAgo(30)),
                to: to ?? day(today),
                groupBy: group_by,
                userId: user_id,
                flowId: flow_id,
                limit: group_by === 'user' || group_by === 'flow' ? limit : undefined
            });
            return textResult({
                ...result,
                note: group_by !== 'month' && result.groupBy === undefined
                    ? 'This core version groups messages by month only (day, user and flow need core 6.6).'
                    : undefined
            });
        } catch (err) {
            if (err instanceof ApiError && err.status === 404) {
                throw new Error(`The "${view}" view needs Appmixer core 6.6 or newer.`);
            }
            throw err;
        }
    }));

    // ---- Quotas (read-only) --------------------------------------------------

    server.registerTool('list_quota_managers', {
        title: 'List Quota Managers',
        description: 'The quota managers that throttle connectors\' API calls (rate limits per ' +
            'connector, user or account): which exist and which an admin customized in the ' +
            'Backoffice. Give name for one manager with its source code (its rules). Read-only: ' +
            'quotas are edited in the Backoffice. Admin only.',
        inputSchema: {
            name: z.string().min(1).optional()
                .describe('A manager\'s full name, e.g. "appmixer:slack", for its source.'),
            search: z.string().min(1).optional().describe('Only managers whose name contains this.')
        },
        annotations: { readOnlyHint: true }
    }, admin(async ({ name, search }) => {
        const managers = await client.listQuotaManagers(name ?? search);
        if (name) {
            const manager = managers.find(entry => entry.name === name);
            if (!manager) {
                throw new Error(`No quota manager "${name}". Similar: ${managers.map(entry => entry.name).join(', ') || 'none'}.`);
            }
            return textResult({ ...describeQuotaManager(manager), source: truncate(quotaSource(manager.source), 15_000) });
        }
        // A tenant has one manager per connector, hundreds of them: names only, details for the
        // customized ones.
        return textResult({
            total: managers.length,
            customized: managers.filter(entry => entry.isCustom).map(describeQuotaManager),
            names: managers.map(entry => String(entry.name)).sort()
        });
    }));

    // ---- Stopping a module's flows -------------------------------------------

    server.registerTool('stop_module_flows', {
        title: 'Stop Module Flows',
        description: 'Stop every running flow, of every user, that uses a connector module, e.g. ' +
            'before upgrading or removing it, or when it misbehaves. Users have to start their flows ' +
            'again. Check what will stop with get_component_usage first, and confirm with the user. ' +
            'Admin only.',
        inputSchema: {
            module: z.string().min(1).describe('The module, e.g. "appmixer.slack" (vendor.connector).'),
            wait_seconds: waitSeconds
        },
        annotations: { destructiveHint: true, idempotentHint: true }
    }, admin(async ({ module, wait_seconds }) => {
        const name = module.trim().replace(/:/g, '.');
        const { ticket } = await client.stopModuleFlows(name);
        const task = await waitFor(() => client.getSystemTask(ticket), wait_seconds * 1000);
        return textResult({
            module: name,
            ...describeSystemTask(ticket, task, 'Still stopping; check again with get_admin_task.')
        });
    }));

    // ---- Usage -----------------------------------------------------------------

    server.registerTool('get_usage_report', {
        title: 'Get Usage Report',
        description: 'Report which users exceed their limits. "storage": each user\'s data store and ' +
            'file usage against their quota; "flow_limits": users over their flow, running-flow or ' +
            'components-per-flow limits. A report is computed in the background: call without ' +
            'ticket to start one, then with the returned ticket until it is completed. Admin only.',
        inputSchema: {
            kind: z.enum(['storage', 'flow_limits']),
            ticket: z.string().optional().describe('A report started earlier; omit to start a new one.'),
            limit: z.number().int().min(1).max(100).default(20).describe('Rows of the report to show.'),
            wait_seconds: waitSeconds
        },
        annotations: { readOnlyHint: true }
    }, admin(async ({ kind, ticket, limit, wait_seconds }) => {
        const reportKind = kind as ReportKind;
        const id = ticket ?? (await client.startReport(reportKind)).ticket;
        const report = await waitFor(() => client.getReport(reportKind, id), wait_seconds * 1000);
        const status = report.status ?? (report as { state?: string }).state;
        if (status !== 'completed') {
            return textResult({
                ticket: id,
                status: status ?? 'unknown',
                error: report.err,
                next: status === 'in_progress' ? 'Still computing; call get_usage_report again with this ticket.' : undefined
            });
        }
        const strip = (row: Record<string, unknown>) => {
            const { _id, ticket: _t, _metadata, ...rest } = row;
            return rest;
        };
        if (reportKind === 'storage') {
            const rows = (report.reports as Record<string, unknown>[] | undefined) ?? [];
            const violating = rows.filter(row => row.violatesLimit || row.isBlocked);
            return textResult({
                ticket: id,
                status,
                summary: report.summary,
                totalRows: rows.length,
                violating: violating.slice(0, limit).map(describeStorageRow),
                largestFirst: rows.slice(0, limit).map(describeStorageRow)
            });
        }
        const { status: _s, state: _st, stepsDone: _d, stepsTotal: _tt, metadata, ...rest } = report as Record<string, unknown>;
        return textResult({ ticket: id, status, summary: metadata ? strip(metadata as Record<string, unknown>) : undefined, ...rest });
    }));

    server.registerTool('get_component_usage', {
        title: 'Get Component Usage',
        description: 'Show how much the tenant\'s flows use connectors and components: per component ' +
            'type, how many times it is used, in how many flows (running ones too) and by how many ' +
            'users. Use it before stop_module_flows or before removing a connector. The numbers come ' +
            'from an index core refreshes periodically; rebuild refreshes it first. Admin only.',
        inputSchema: {
            component: z.string().optional()
                .describe('Text in the component type, e.g. "appmixer.slack" or "SendChannelMessage".'),
            user_id: objectId.optional().describe('Only flows of this user.'),
            running_only: z.boolean().default(false).describe('Only running flows.'),
            rebuild: z.boolean().default(false).describe('Rebuild the index first (slower).'),
            limit: z.number().int().min(1).max(200).default(50).describe('Component types to show.')
        },
        annotations: { readOnlyHint: true }
    }, admin(async ({ component, user_id, running_only, rebuild, limit }) => {
        if (rebuild) await client.rebuildComponentUsage();
        const rows = await client.getComponentUsage({
            componentType: component?.trim().replace(/:/g, '.'),
            userId: user_id,
            stage: running_only ? 'running' : undefined,
            limit: 10_000
        });
        const summary = summarizeComponentUsage(Array.isArray(rows) ? rows : []);
        return textResult({
            componentTypes: summary.length,
            rowsRead: Array.isArray(rows) ? rows.length : 0,
            note: Array.isArray(rows) && rows.length >= 10_000 ? 'Only the first 10,000 uses were counted; narrow with component or user_id.' : undefined,
            usage: summary.slice(0, limit)
        });
    }));

    server.registerTool('get_copilot_usage', {
        title: 'Get Copilot Usage',
        description: 'Show how many Copilot requests and tokens the tenant used, by user, group or ' +
            'scope, for a period (default: this month). With month, a day-by-day series instead. ' +
            'With user_id and requests, that user\'s individual requests. Admin only.',
        inputSchema: {
            group_by: z.enum(['user', 'group', 'scope']).default('user'),
            from: z.string().optional().describe('ISO date; default the first day of this month.'),
            to: z.string().optional().describe('ISO date; default today.'),
            user_id: objectId.optional(),
            group_id: objectId.optional(),
            scope: z.string().optional(),
            search: z.string().optional().describe('Text in the user, group or scope name.'),
            month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe('YYYY-MM: daily totals for that month.'),
            requests: z.boolean().default(false).describe('With user_id: list that user\'s requests.'),
            limit: z.number().int().min(1).max(100).default(20),
            offset: z.number().int().min(0).default(0)
        },
        annotations: { readOnlyHint: true }
    }, admin(async ({ group_by, from, to, user_id, group_id, scope, search, month, requests, limit, offset }) => {
        try {
            if (requests) {
                if (!user_id) throw new Error('requests needs user_id.');
                return textResult(await client.getCopilotUserRequests(user_id, { from, to, limit, offset }));
            }
            if (month) {
                return textResult(await client.getCopilotDailyUsage({ month, user: user_id, group: group_id, scope }));
            }
            return textResult(await client.getCopilotUsage({
                groupBy: group_by, from, to, user: user_id, group: group_id, scope, q: search, limit, offset
            }));
        } catch (err) {
            if (err instanceof ApiError && (err.status === 404 || err.status === 503)) {
                throw new Error('Copilot usage is not available on this tenant: Copilot or its telemetry ' +
                    'is not enabled.');
            }
            throw err;
        }
    }));
}
