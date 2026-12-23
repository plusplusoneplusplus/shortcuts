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
import { runRemoteServerOp } from '@plusplusoneplusplus/coc-native';
import { createCocClient, createCocTransport, SandboxService, SandboxState, type Sandbox } from '@plusplusoneplusplus/coc-api';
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
    repos: Array<{ name: string; uncommitted: boolean; unpushedCommits: number; unreadable?: boolean }>;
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

export function sandboxRow(sandbox: Sandbox): SandboxRow {
    return runRemoteServerOp({ op: 'sandboxRow', sandbox });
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

    return async args => {
        const { server: serverId, sandbox: id, effectiveUrl } = runRemoteServerOp<{ server: string; sandbox: string; effectiveUrl?: string }>({
            op: 'sandboxRequest', action: args.action, actions: SANDBOX_ACTIONS, server: args.server, sandbox: args.sandbox,
            servers: options.remoteServers?.list() ?? [],
        });
        const action = args.action as SandboxAction;
        const client = effectiveUrl ? remoteClient(effectiveUrl) : options.localClient?.();
        if (!client) {throw new Error('This server has no sandboxes.');}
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
                const blockers = runRemoteServerOp<SandboxBlockers | undefined>({ op: 'sandboxBlockers', closeCheck });
                if (blockers) {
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
