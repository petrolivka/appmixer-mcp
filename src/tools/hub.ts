import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AppmixerClient } from '../client.js';
import { ApiError } from '../errors.js';
import { safeHandler, textResult } from '../format.js';

/**
 * Automation Hub: the catalogue where end users find and activate integrations.
 * get_hub_analytics belongs to the integrations toolset (anyone publishing
 * integrations sees their own templates); the settings tools are admin.
 */

function hubErrors(err: unknown): never {
    if (err instanceof ApiError && err.status === 404) {
        throw new Error('This tenant\'s Appmixer core has no Automation Hub API.');
    }
    if (err instanceof ApiError && err.status === 403) {
        throw new Error('The tenant refused: this needs an Appmixer user with the admin scope.');
    }
    throw err;
}

const hub = <A>(handler: (args: A) => Promise<ReturnType<typeof textResult>>) =>
    safeHandler<A>(args => handler(args).catch(hubErrors));

const normalize = (email: string) => email.toLowerCase().trim();

/**
 * Applies the changes to a copy of the settings: emails added to and removed from
 * sharing.allowedEmails (case-insensitive, no duplicates), top-level keys set or, with null,
 * removed. Core replaces the whole object on save, so everything else is kept as it was.
 */
export function mergeHubSettings(current: Record<string, unknown>, changes: {
    allow_emails?: string[]; disallow_emails?: string[]; set?: Record<string, unknown>;
}) {
    const next: Record<string, unknown> = JSON.parse(JSON.stringify(current ?? {}));
    for (const [key, value] of Object.entries(changes.set ?? {})) {
        if (value === null) delete next[key];
        else next[key] = value;
    }
    if (changes.allow_emails?.length || changes.disallow_emails?.length) {
        const sharing = (next.sharing && typeof next.sharing === 'object' ? next.sharing : {}) as Record<string, unknown>;
        const emails = Array.isArray(sharing.allowedEmails) ? (sharing.allowedEmails as string[]) : [];
        const removed = new Set((changes.disallow_emails ?? []).map(normalize));
        const kept = emails.filter(email => !removed.has(normalize(email)));
        for (const email of changes.allow_emails ?? []) {
            if (!kept.some(existing => normalize(existing) === normalize(email))) kept.push(email.trim());
        }
        next.sharing = { ...sharing, allowedEmails: kept };
    }
    return next;
}

function describeSettings(settings: Record<string, unknown>) {
    const emails = (settings.sharing as { allowedEmails?: unknown } | undefined)?.allowedEmails;
    const count = Array.isArray(emails) ? emails.length : 0;
    return {
        settings,
        shareLogin: count
            ? `${count} email address(es) may sign in to the Hub through a share link.`
            : 'Nobody may sign in to the Hub through a share link (sharing.allowedEmails is empty).'
    };
}

export function registerHubTools(server: McpServer, client: AppmixerClient): void {

    server.registerTool('get_hub_analytics', {
        title: 'Get Automation Hub Analytics',
        description: 'How the integrations offered in the Automation Hub do over the last 30 days: ' +
            'running instances, active users, messages and success rate (with the change against ' +
            'the 30 days before), and the top templates by popularity, activity, adoption and ' +
            'success rate. Covers your own templates; an admin sees every template on the tenant.',
        inputSchema: {},
        annotations: { readOnlyHint: true }
    }, hub(async () => {
        const result = await client.getHubAnalytics();
        const lists = (result.lists ?? {}) as Record<string, unknown[]>;
        const empty = Object.values(lists).every(list => !Array.isArray(list) || !list.length);
        return textResult({
            window: 'last 30 days; delta is the relative change against the 30 days before',
            ...result,
            note: empty ? 'No published integration templates yet (see list_integrations).' : undefined
        });
    }));

    server.registerTool('get_hub_settings', {
        title: 'Get Automation Hub Settings',
        description: 'The Automation Hub settings, above all who may sign in to the Hub through a ' +
            'share link (sharing.allowedEmails; empty means nobody). Admin only.',
        inputSchema: {},
        annotations: { readOnlyHint: true }
    }, hub(async () => {
        const result = await client.getHubSettings();
        return textResult({ ...describeSettings(result.settings ?? {}), updatedAt: result.updatedAt });
    }));

    server.registerTool('set_hub_settings', {
        title: 'Set Automation Hub Settings',
        description: 'Change the Automation Hub settings: allow or disallow email addresses to sign ' +
            'in to the Hub through a share link, or set other top-level settings (null removes ' +
            'one). Settings not mentioned stay as they are. Returns the settings before and after. ' +
            'Confirm with the user first. Admin only.',
        inputSchema: {
            allow_emails: z.array(z.string().email()).max(500).optional()
                .describe('Add these to sharing.allowedEmails.'),
            disallow_emails: z.array(z.string().email()).max(500).optional()
                .describe('Remove these from sharing.allowedEmails.'),
            set: z.record(z.string(), z.unknown()).optional()
                .describe('Top-level settings to set; null removes a key. Use allow_emails for sharing.')
        },
        annotations: { destructiveHint: true, idempotentHint: true }
    }, hub(async ({ allow_emails, disallow_emails, set }) => {
        if (!allow_emails?.length && !disallow_emails?.length && !set) {
            throw new Error('Nothing to change: give allow_emails, disallow_emails or set.');
        }
        if (set && 'sharing' in set && (allow_emails?.length || disallow_emails?.length)) {
            throw new Error('Give sharing either through set or through allow_emails/disallow_emails, not both.');
        }
        const before = (await client.getHubSettings()).settings ?? {};
        const after = mergeHubSettings(before, { allow_emails, disallow_emails, set });
        if (JSON.stringify(after) === JSON.stringify(before)) {
            return textResult({ changed: false, ...describeSettings(before) });
        }
        const saved = await client.setHubSettings(after);
        return textResult({ changed: true, before, after: describeSettings(saved.settings ?? after) });
    }));
}
