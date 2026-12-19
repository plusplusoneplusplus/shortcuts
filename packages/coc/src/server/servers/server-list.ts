/**
 * `list_remote_servers`: every machine a thread can run on (this one first, as
 * `local`, then each registered remote CoC server) with its connection state
 * and sandbox capacity, so an agent can pick a `server` for a sandbox thread.
 *
 * Capacity comes from each server's own `SandboxService.GetSandboxCapacity`. Listing
 * never connects an idle tunnel, and rows never carry paths, URLs or
 * credentials (the disk location is dropped).
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { createCocClient, createCocTransport, SandboxService } from '@plusplusoneplusplus/coc-api';
import { capacityJson } from '../sandboxes/sandbox-messages';
import type { SandboxHostLoad, SandboxManagerStatus } from '@plusplusoneplusplus/coc-shared/coc';
import type { RemoteServerSource } from './workspace-directory';

export const LOCAL_SERVER_ROW_ID = 'local';

export type ServerConnection = 'online' | 'connecting' | 'not-connected' | 'offline';

export interface ServerSandboxSummary {
    /** `ok`, or why a new sandbox would be refused now. */
    state: SandboxManagerStatus['state'];
    slots: SandboxManagerStatus['capacity'];
    perRepo: SandboxManagerStatus['perRepo'];
    disk: { freeGb?: number; minFreeGb: number; cacheGb: number };
    /** Repos already cloned there (`host/owner/repo`); a warm cache starts faster. */
    cachedRepos: SandboxManagerStatus['cachedRepos'];
    /** Git sign-in per host; a server that can't sign in to a repo's host can't clone it. */
    signIns: SandboxManagerStatus['auth'];
    /** The machine's live load; absent from older servers. */
    machine?: ServerMachineSummary;
}

export interface ServerMachineSummary {
    cpus: number;
    loadAvg1m: number;
    memGb: { total: number; available?: number };
    /** Sandboxes preparing or running a chat, and how many fit before the machine is busy. */
    busySandboxes: number;
    maxBusy: number;
    /** Why a new thread should not go here now; absent when it has room. */
    busy?: string;
}

export interface ServerListRow {
    /** `local`, or the remote's registry id (the `server` argument for a sandbox thread). */
    id: string;
    name: string;
    kind: 'local' | 'url' | 'devtunnel' | 'ssh';
    connection: ServerConnection;
    sandboxes?: ServerSandboxSummary;
    /** Why `sandboxes` is missing. */
    error?: string;
    /** Where the calling project's new threads run (its "Run chats on"); chat tool only. */
    projectDefault?: true;
}

export interface ServerListOptions {
    remoteServers?: RemoteServerSource;
    /** This server's manager status, answered for its own projects. */
    localStatus?: () => Promise<SandboxManagerStatus>;
    localName?: () => string;
    fetchImpl?: typeof fetch;
    /** Per-remote timeout. Default 4s. */
    timeoutMs?: number;
}

const GB = 1024 ** 3;

function toGb(bytes: number): number {
    return Math.round((bytes / GB) * 10) / 10;
}

/**
 * Why a machine has no room for another thread now, or undefined when it has:
 * as many busy sandboxes as its `maxBusy`, or less available memory than its
 * `minAvailableMemBytes` (when the machine reports available memory).
 */
export function hostBusyReason(load: SandboxHostLoad): string | undefined {
    if (load.busySandboxes >= load.maxBusy) {
        return `${load.busySandboxes} sandbox${load.busySandboxes === 1 ? ' is' : 'es are'} already working there (limit ${load.maxBusy} on ${load.cpus} CPU${load.cpus === 1 ? '' : 's'})`;
    }
    if (load.minAvailableMemBytes > 0 && load.availableMemBytes !== undefined && load.availableMemBytes < load.minAvailableMemBytes) {
        return `only ${toGb(load.availableMemBytes)} GB of memory is available (keeps ${toGb(load.minAvailableMemBytes)} GB free)`;
    }
    return undefined;
}

function summarizeMachine(load: SandboxHostLoad): ServerMachineSummary {
    const busy = hostBusyReason(load);
    return {
        cpus: load.cpus,
        loadAvg1m: load.loadAvg1m,
        memGb: { total: toGb(load.totalMemBytes), ...(load.availableMemBytes === undefined ? {} : { available: toGb(load.availableMemBytes) }) },
        busySandboxes: load.busySandboxes,
        maxBusy: load.maxBusy,
        ...(busy ? { busy } : {}),
    };
}

export function summarizeSandboxStatus(status: SandboxManagerStatus): ServerSandboxSummary {
    return {
        state: status.state,
        slots: status.capacity,
        perRepo: status.perRepo,
        disk: {
            ...(status.disk.freeBytes === undefined ? {} : { freeGb: toGb(status.disk.freeBytes) }),
            minFreeGb: toGb(status.disk.minFreeBytes),
            cacheGb: toGb(status.disk.cacheBytes),
        },
        cachedRepos: status.cachedRepos,
        signIns: status.auth,
        ...(status.host ? { machine: summarizeMachine(status.host) } : {}),
    };
}

export function toConnection(status: string | undefined): ServerConnection {
    if (status === 'online' || status === 'connecting') {return status;}
    if (status === 'idle' || status === undefined) {return 'not-connected';}
    return 'offline';
}

function errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

export function createServerList(options: ServerListOptions): () => Promise<ServerListRow[]> {
    const fetchImpl = options.fetchImpl ?? fetch;
    const timeoutMs = options.timeoutMs ?? 4_000;

    async function localRow(): Promise<ServerListRow> {
        const row: ServerListRow = { id: LOCAL_SERVER_ROW_ID, name: options.localName?.() || 'This computer', kind: 'local', connection: 'online' };
        if (!options.localStatus) {return { ...row, error: 'Sandboxes are unavailable on this server.' };}
        try {
            return { ...row, sandboxes: summarizeSandboxStatus(await options.localStatus()) };
        } catch (err) {
            return { ...row, error: `Sandbox status unavailable: ${errorText(err)}` };
        }
    }

    async function remoteStatus(baseUrl: string): Promise<SandboxManagerStatus> {
        const client = createCocClient(SandboxService, createCocTransport({ baseUrl, fetch: fetchImpl }));
        try {
            return capacityJson(await client.getSandboxCapacity({}, { timeoutMs }));
        } catch (err) {
            if (err instanceof ConnectError && (err.code === Code.Unimplemented || err.code === Code.NotFound)) {
                throw new Error('this server runs an older CoC without sandbox status');
            }
            throw new Error(err instanceof ConnectError ? err.rawMessage : errorText(err));
        }
    }

    return async () => {
        const remotes = options.remoteServers?.list() ?? [];
        return Promise.all([
            localRow(),
            ...remotes.map(async (server): Promise<ServerListRow> => {
                const row: ServerListRow = { id: server.id, name: server.label || server.id, kind: server.kind, connection: toConnection(server.status) };
                if (row.connection !== 'online' || !server.effectiveUrl) {return row;}
                try {
                    return { ...row, sandboxes: summarizeSandboxStatus(await remoteStatus(server.effectiveUrl)) };
                } catch (err) {
                    return { ...row, error: `Sandbox status unavailable: ${errorText(err)}` };
                }
            }),
        ]);
    };
}

/** Tool description shared by the chat tool and the `/mcp` tool. */
export const LIST_REMOTE_SERVERS_DESCRIPTION =
    'List the machines a thread can run on: this one (`id: "local"`) and each registered remote CoC server. '
    + 'Each row has `id`, `name`, `kind`, `connection` (`online` | `connecting` | `not-connected` | `offline`) and, when the server answered, '
    + '`sandboxes`: `state` (`ok`, or why a new sandbox would be refused: `full`, `low-disk`, `hosting-off`), `slots` (max, active, preparing, parked), '
    + '`perRepo` limits and usage, `disk` in GB, `cachedRepos` (repos already cloned there start faster) and `signIns` per Git host '
    + '(a server that is not signed in to a repo\'s host cannot clone it), and `machine`: `cpus`, `loadAvg1m`, `memGb`, `busySandboxes` (preparing or running a chat) of `maxBusy`, '
    + 'and `busy` when it has no room for another thread now. Prefer a machine without `busy` and with spare CPUs and memory for heavy (build/compile) work; '
    + 'do not stack heavy threads on a small machine. `error` says why `sandboxes` is missing. '
    + 'From a project chat, `projectDefault: true` marks the server the project\'s threads run on by default. '
    + 'A remote that is `offline` or `not-connected` can be reconnected with update_remote_server. Read-only.';
