/**
 * Admin data operations (Server.data_stats, WipeData, RestartServer), aimed
 * at the same server, and through the same fetch, as the clone-aware
 * `CocClient` the caller holds.
 */

import { ServerService, type DataStats } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from './coc-client';
import { createRpcClient } from './rpc';

type ClientLike = Pick<CocClient, 'options'>;

/** The RPC target behind a CocClient: its REST base and its fetch. */
function targetOf(client: ClientLike): { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> } {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch };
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
