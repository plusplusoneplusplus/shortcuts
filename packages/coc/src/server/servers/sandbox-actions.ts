/**
 * `manage_sandbox`: list, close or delete the sandboxes a CoC server hosts,
 * this one (`local`) or a registered remote, over each server's own
 * `SandboxService` (ListSandboxes, GetSandbox close check, UpdateSandbox,
 * DeleteSandbox). New actions add a member to {@link SANDBOX_ACTIONS}.
 *
 * `delete` without `force` first asks the host what deleting would cut short
 * (running or waiting chats, uncommitted changes, commits no remote branch
 * has) and refuses with that list; the host itself still refuses while a chat
 * runs, even with `force`.
 */

import { Code, ConnectError, type Client } from '@connectrpc/connect';
import { createCocClient, createCocTransport, SandboxPullRequestState, SandboxService, SandboxState, type Sandbox } from '@plusplusoneplusplus/coc-api';
import { LOCAL_SERVER_ROW_ID, toConnection } from './server-list';
import type { RemoteServerSource } from './workspace-directory';

export const SANDBOX_ACTIONS = ['list', 'close', 'delete'] as const;
export type SandboxAction = typeof SANDBOX_ACTIONS[number];

export type SandboxClient = Pick<Client<typeof SandboxService>, 'listSandboxes' | 'getSandbox' | 'updateSandbox' | 'deleteSandbox'>;

export interface SandboxRow {
    id: string;
    title: string;
    state: 'preparing' | 'ready' | 'failed' | 'parked' | 'removed';
    /** Who made it: `this server`, or the requesting server's label or identity. */
    usedBy: string;
    project?: string;
    branch: string;
    repos: string[];
    chats: { total: number; running: number; waiting: number };
    pullRequests?: Array<{ repo: string; url: string; state?: 'open' | 'draft' | 'merged' | 'closed' }>;
    sizeGb?: number;
    activityAt?: string;
    error?: string;
}

export interface SandboxBlockers {
    running: Array<{ chatId: string; title?: string }>;
    waiting: Array<{ chatId: string; title?: string; questions: number }>;
    repos: Array<{ name: string; uncommitted: boolean; unpushedCommits: number }>;
}

export type SandboxActionResult =
    | { server: string; action: 'list'; sandboxes: SandboxRow[] }
    | { server: string; action: 'close' | 'delete'; sandbox: SandboxRow }
    | { server: string; action: 'delete'; sandbox: string; refused: string; blockers: SandboxBlockers };

export interface SandboxActionArgs {
    server: string;
    action: string;
    sandbox?: string;
    force?: boolean;
}

export interface SandboxActionsOptions {
    remoteServers?: RemoteServerSource;
    /** This server's own SandboxService; absent when it has none. */
    localClient?: () => SandboxClient | undefined;
    /** A remote's SandboxService at its base URL (tests replace it). */
    remoteClient?: (baseUrl: string) => SandboxClient;
    fetchImpl?: typeof fetch;
    /** Per call. Default 20s (a delete removes worktrees). */
    timeoutMs?: number;
}

export type ManageSandbox = (args: SandboxActionArgs) => Promise<SandboxActionResult>;

const STATE: Record<number, SandboxRow['state']> = {
    [SandboxState.PREPARING]: 'preparing', [SandboxState.READY]: 'ready', [SandboxState.FAILED]: 'failed',
    [SandboxState.PARKED]: 'parked', [SandboxState.REMOVED]: 'removed',
};
const PR_STATE: Record<number, 'open' | 'draft' | 'merged' | 'closed'> = {
    [SandboxPullRequestState.OPEN]: 'open', [SandboxPullRequestState.DRAFT]: 'draft',
    [SandboxPullRequestState.MERGED]: 'merged', [SandboxPullRequestState.CLOSED]: 'closed',
};
const RUNNING = new Set(['running', 'queued', 'cancelling']);
const GB = 1024 ** 3;

function iso(t: Sandbox['activityAt']): string | undefined {
    if (!t) {return undefined;}
    return new Date(Number(t.seconds) * 1000 + Math.floor(t.nanos / 1e6)).toISOString();
}

export function sandboxRow(s: Sandbox): SandboxRow {
    const size = Number(s.sizeBytes);
    const activityAt = iso(s.activityAt) ?? iso(s.updatedAt) ?? iso(s.createdAt);
    const prs = s.pullRequests.length ? s.pullRequests : s.repoDetails.flatMap(r => r.pullRequest ? [r.pullRequest] : []);
    const project = s.projectName || s.projectId || s.origin?.project || '';
    return {
        id: s.id,
        title: s.title,
        state: STATE[s.state] ?? 'removed',
        usedBy: s.local ? 'this server' : s.serverLabel || s.serverId || s.origin?.server || 'another server',
        ...(project ? { project } : {}),
        branch: s.branch,
        repos: s.repos,
        chats: {
            total: s.chats.length,
            running: s.chats.filter(c => RUNNING.has(c.status)).length,
            waiting: s.chats.filter(c => c.waitingOnYou || c.pendingQuestions > 0).length,
        },
        ...(prs.length ? { pullRequests: prs.map(p => ({ repo: p.repo, url: p.url, ...(PR_STATE[p.state] ? { state: PR_STATE[p.state] } : {}) })) } : {}),
        ...(size > 0 ? { sizeGb: Math.round((size / GB) * 10) / 10 } : {}),
        ...(activityAt ? { activityAt } : {}),
        ...(s.error ? { error: s.error } : {}),
    };
}

function rpcText(err: unknown): string {
    if (err instanceof ConnectError) {
        if (err.code === Code.Unimplemented) {return 'this server runs an older CoC without the sandbox API; update it first';}
        return err.rawMessage;
    }
    return err instanceof Error ? err.message : String(err);
}

export function createSandboxActions(options: SandboxActionsOptions): ManageSandbox {
    const timeoutMs = options.timeoutMs ?? 20_000;
    const remoteClient = options.remoteClient
        ?? ((baseUrl: string) => createCocClient(SandboxService, createCocTransport({ baseUrl, fetch: options.fetchImpl ?? fetch })));

    function clientFor(serverId: string): SandboxClient {
        if (serverId === LOCAL_SERVER_ROW_ID) {
            const local = options.localClient?.();
            if (!local) {throw new Error('This server has no sandboxes.');}
            return local;
        }
        const server = options.remoteServers?.list().find(s => s.id === serverId);
        if (!server) {throw new Error(`No server "${serverId}". Use \`local\` or an id from list_remote_servers.`);}
        const name = server.label || server.id;
        const connection = toConnection(server.status);
        if (connection !== 'online' || !server.effectiveUrl) {
            throw new Error(`"${name}" is ${connection}; reconnect it with update_remote_server first.`);
        }
        return remoteClient(server.effectiveUrl);
    }

    return async args => {
        const action = args.action as SandboxAction;
        if (!(SANDBOX_ACTIONS as readonly string[]).includes(action)) {
            throw new Error(`Unknown action "${args.action}". Supported: ${SANDBOX_ACTIONS.join(', ')}.`);
        }
        const serverId = (args.server ?? '').trim() || LOCAL_SERVER_ROW_ID;
        const id = (args.sandbox ?? '').trim();
        if (action !== 'list' && !/^[A-Za-z0-9]+$/.test(id)) {
            throw new Error(`\`sandbox\` is required for ${action}: an id from manage_sandbox list or project_threads.`);
        }
        const client = clientFor(serverId);
        try {
            if (action === 'list') {
                const { sandboxes } = await client.listSandboxes({}, { timeoutMs });
                return { server: serverId, action, sandboxes: sandboxes.map(sandboxRow).filter(s => s.state !== 'removed') };
            }
            if (action === 'close') {
                const { sandbox } = await client.updateSandbox(
                    { sandbox: { id, state: SandboxState.PARKED }, updateMask: { paths: ['state'] }, stopChats: !!args.force }, { timeoutMs });
                return { server: serverId, action, sandbox: sandboxRow(sandbox!) };
            }
            if (!args.force) {
                const { closeCheck } = await client.getSandbox({ id, closeCheck: true }, { timeoutMs });
                const blockers: SandboxBlockers = {
                    running: (closeCheck?.running ?? []).map(c => ({ chatId: c.chatId, ...(c.title ? { title: c.title } : {}) })),
                    waiting: (closeCheck?.waiting ?? []).map(c => ({ chatId: c.chatId, ...(c.title ? { title: c.title } : {}), questions: c.pendingQuestions })),
                    repos: (closeCheck?.repos ?? []).map(r => ({ name: r.name, uncommitted: r.uncommitted, unpushedCommits: r.unpushedCommits })),
                };
                if (blockers.running.length || blockers.waiting.length || blockers.repos.length) {
                    return {
                        server: serverId, action, sandbox: id, blockers,
                        refused: 'Deleting would lose work or cut chats short (see blockers). Close it instead to keep its branch, '
                            + 'or pass force: true to delete anyway (still refused while a chat runs).',
                    };
                }
            }
            const { sandbox } = await client.deleteSandbox({ id, force: !!args.force }, { timeoutMs });
            return { server: serverId, action, sandbox: sandboxRow(sandbox!) };
        } catch (err) {
            throw new Error(rpcText(err));
        }
    };
}

/** Tool description shared by the chat tool and the `/mcp` tool. */
export const MANAGE_SANDBOX_DESCRIPTION =
    'List, close or delete the sandboxes a CoC server hosts. `server` is `local` (this machine, the default) or a remote id from list_remote_servers. '
    + '`list` returns every sandbox there (any project or machine that made it): id, title, state, usedBy, project, branch, repos, chat counts '
    + '(running, waiting on the user), pull requests, size and last activity. '
    + '`close` parks one (`sandbox` id): its worktrees are removed and its branch kept, so messaging its thread brings it back; '
    + '`force` also stops chats still running in it. '
    + '`delete` removes it for good, branch included. Without `force` it first checks and refuses (with `blockers`) when chats run or wait on the user, '
    + 'or a repo has uncommitted changes or commits no remote branch has; with `force` it deletes anyway, but never while a chat runs. '
    + 'Prefer `close` unless the work is merged or unwanted. project_threads rows give each sandbox thread\'s `server` and `sandbox`.';
