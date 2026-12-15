/**
 * Server info (ServerService.GetServer) and admin data operations
 * (Server.data_stats, WipeData, RestartServer), aimed at the same server, and through the same fetch, as
 * the clone-aware `CocClient` the caller holds.
 */

import { timestampDate } from '@bufbuild/protobuf/wkt';
import { ServerService, type DataStats } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from './coc-client';
import { createRpcClient } from './rpc';

type ClientLike = Pick<CocClient, 'options'>;

/** The RPC target behind a CocClient: its REST base and its fetch. */
function targetOf(client: ClientLike): { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> } {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch };
}

export interface ServerInfo {
    /** Display name (configured server name or short host name). */
    name?: string;
    version?: string;
    commit?: string;
    /** Durable installation identity. */
    serverIdentity?: string;
    /** Content hash of the dashboard bundle the server serves now. */
    dashboardBuild?: string;
    /** Chats (processes) in the store. */
    processCount: number;
    /** Seconds since the server process started. */
    uptime?: number;
}

const text = (v: string): string | undefined => v.trim() ? v : undefined;

export interface ServerInfoOptions {
    signal?: AbortSignal;
    /**
     * What the caller reads. `identity` marks an identity check (only
     * `serverIdentity` is read); the RPC answers everything either way.
     */
    fields?: 'all' | 'identity';
}

/** ServerService.GetServer for the server behind `client`. */
export async function getServerInfo(client: ClientLike, options: ServerInfoOptions = {}): Promise<ServerInfo> {
    const { server } = await createRpcClient(ServerService, targetOf(client)).getServer({}, { signal: options.signal });
    const startedAt = server?.startedAt ? timestampDate(server.startedAt).getTime() : NaN;
    return {
        name: text(server?.name ?? ''),
        version: text(server?.version ?? ''),
        commit: text(server?.commit ?? ''),
        serverIdentity: text(server?.identity ?? ''),
        dashboardBuild: text(server?.dashboardBuild ?? ''),
        processCount: Number(server?.chatCount ?? 0),
        uptime: Number.isFinite(startedAt) ? Math.max(0, (Date.now() - startedAt) / 1000) : undefined,
    };
}

/** Runtime data sizes: what a wipe deletes (or deleted). */
export interface AdminDataCounts {
    processes: number;
    workspaces: number;
    queues: number;
    schedules: number;
    gitOps: number;
    repoPreferences: number;
    preferences: boolean;
    preservedFiles: string[];
    errors: string[];
}

export interface AdminDataStats extends AdminDataCounts {
    /** Storage backend, for example "sqlite". */
    backend: string;
    /** Database file path, when it exists. */
    dbPath?: string;
}

function counts(s: DataStats | undefined): AdminDataCounts {
    return {
        processes: Number(s?.processes ?? 0), workspaces: Number(s?.workspaces ?? 0), queues: Number(s?.queues ?? 0),
        schedules: Number(s?.schedules ?? 0), gitOps: Number(s?.gitOps ?? 0), repoPreferences: Number(s?.repoPreferences ?? 0),
        preferences: s?.preferences ?? false, preservedFiles: [...(s?.preservedFiles ?? [])], errors: [...(s?.errors ?? [])],
    };
}

export interface AdminApi {
    getDataStats(options?: { signal?: AbortSignal }): Promise<AdminDataStats>;
    /** Deletes all runtime data; config files stay. */
    wipeData(): Promise<AdminDataCounts>;
    /** Restarts the server; answers before it goes. */
    restart(): Promise<void>;
}

export function adminApi(client: ClientLike): AdminApi {
    const rpc = () => createRpcClient(ServerService, targetOf(client));
    return {
        async getDataStats(options = {}) {
            const { server } = await rpc().getServer({ readMask: { paths: ['data_stats'] } }, { signal: options.signal });
            const res = server?.dataStats;
            return { ...counts(res?.stats), backend: res?.backend ?? '', ...(res?.dbPath ? { dbPath: res.dbPath } : {}) };
        },
        async wipeData() {
            return counts((await rpc().wipeData({})).deleted);
        },
        async restart() {
            await rpc().restartServer({});
        },
    };
}
