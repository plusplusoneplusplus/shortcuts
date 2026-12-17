/**
 * Remote workspace aggregation (AC-01).
 *
 * Folds workspaces from SSH/devtunnel-connected remote CoC servers into the
 * local repo data flow. For each ONLINE remote server we fetch its
 * `/api/workspaces` + git-info batch at the server's `effectiveUrl`
 * (the already-forwarded `http://127.0.0.1:{localPort}`, reached through the page
 * server's relay for off-machine viewers), tag every workspace
 * with `{ baseUrl, serverId, serverLabel }` plus a remote marker, and merge the
 * result with the local list. Offline / unreachable servers contribute their
 * LAST-KNOWN list from a persisted cache, each entry flagged `offline`.
 *
 * Routing seam: a remote workspace carries `baseUrl` (= the server's
 * effectiveUrl); local workspaces have none. Server-generated machine-scoped
 * workspace IDs are the primary identity. A dashboard-only `cloneKey` is also
 * attached so cached/legacy duplicate workspace IDs can still be selected and
 * routed without replacing one another.
 *
 * The remote fetch here is intentionally self-contained (a small CocClient bound
 * to `effectiveUrl`); it does NOT re-plumb the shared SPA client (AC-03 owns
 * per-clone request routing).
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { fetchRemoteServers } from '../utils/serverRegistry';
import { CocClient } from '../api/coc-client';
import { dashboardRemoteBaseUrl, type QueueReposResponse, type RemoteServer, type RemoteServerRuntimeStatus, type WorkspaceInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { getSpaCocClient } from '../api/cocClient';
import { registerCloneBaseUrls } from './cloneRegistry';
import { NETWORK_ERROR_TEXT } from '../features/remote-shell/networkError';
import { getRemoteSocketState, markRemoteAnswered, remoteAnsweredRecently, setRemoteReachability } from '../features/remote-shell/remoteConnectionStatus';
import {
    loadRemoteWorkspaceCache,
    saveRemoteWorkspaceCacheEntry,
} from './remoteWorkspaceCache';
import { probeHealth } from './serverProbe';
import { buildRemoteCloneKey } from './cloneIdentity';
import { isRepoGroupWorkspaceId } from './virtualWorkspaceIds';
import { readQueueRepos } from '../queue/queueRpc';
import { listRepoGit, type RepoGit } from './repoGitRead';
import { listWorkspaceRows } from './projectRepos';

/**
 * Remote server connection state, mirrored from the registry's runtime status.
 * Drives the status dot's connection-first blend (AC-05): `offline`/`failed` →
 * offline indicator, `connecting`/`idle` (not yet online) → connecting indicator,
 * `online` → defer to the remote queue status.
 */
export type RemoteConnectionStatus = RemoteServerRuntimeStatus;

/**
 * Remote queue state for a single remote workspace, derived from the remote
 * server's GetQueue include_repos. Same vocabulary as the local clone-status map so
 * the dot renders identically once a server is online.
 */
export type RemoteQueueStatus = 'idle' | 'running' | 'queued' | 'paused';

/** Per-remote routing + provenance attached to every aggregated remote workspace. */
export interface RemoteWorkspaceMarker {
    /** Routing key: the remote server's effectiveUrl (e.g. http://127.0.0.1:4000). */
    baseUrl: string;
    /** Stable registry id of the contributing server (persistence/caching only). */
    serverId: string;
    /** Durable destination identity; independent of the registry alias and endpoint. */
    serverIdentity?: string;
    /** Human-readable server label for badges/grouping. */
    serverLabel: string;
    serverKind?: RemoteServer['kind'];
    /** Dashboard selection/routing key for this exact remote clone. */
    cloneKey?: string;
    /** True when this entry came from cache because the server is offline/unreachable. */
    offline: boolean;
    /**
     * Raw connection state of the contributing server (AC-05). Lets the status
     * dot distinguish `connecting` from `offline` even though both currently take
     * the cached-workspace path. `idle`/`connecting` ⇒ connecting; `offline`/
     * `failed` ⇒ offline; `online` ⇒ use `queue`.
     */
    connection: RemoteConnectionStatus;
    /**
     * Remote queue status for THIS workspace (AC-05), present only for online
     * sources; `'idle'` when the server is offline or the queue fetch failed.
     */
    queue: RemoteQueueStatus;
}

/**
 * A workspace tagged as remote. The marker lives under the `remote` key so
 * downstream code (AC-03/04/05) can reliably tell remote from local: local
 * workspaces never carry `remote` / `baseUrl`.
 */
export type RemoteWorkspaceInfo = WorkspaceInfo & {
    /** Present on remote workspaces only; absent on local ones. */
    remote: RemoteWorkspaceMarker;
    /** Convenience mirror of `remote.baseUrl` (the routing key). */
    baseUrl: string;
};

/** Per-server git-info results keyed by remote workspace id. */
export type RemoteGitInfoMap = Record<string, RepoGit | null>;

export interface RemoteWorkspaceSource {
    serverId: string;
    /** Identity observed for the contributed workspace list, including cached rows. */
    serverIdentity?: string;
    serverLabel: string;
    baseUrl: string;
    /** Whether the contributed workspaces are live (online) or cached (offline). */
    online: boolean;
    workspaces: RemoteWorkspaceInfo[];
    /**
     * The server's repo-group virtual workspaces (`group-<slug>`), tagged the same
     * way but kept OUT of `workspaces` so they never reach the repo grid — a group
     * is a picker entry, not a repository. The dashboard lists them in the picker's
     * "Repo groups" section with this server's badge. (AC-02)
     */
    groupWorkspaces: RemoteWorkspaceInfo[];
    /** git-info keyed by remote workspace id; empty for offline (cached) sources. */
    gitInfo: RemoteGitInfoMap;
}

/**
 * An online server whose workspace list could not be read. Its projects
 * section stays visible with this error and a Retry instead of vanishing.
 */
export interface RemoteSourceFailure {
    serverId: string;
    serverLabel: string;
    baseUrl: string;
    /** Short text to show under the server's heading. */
    message: string;
    /** True when the server lacks the RPC or route this dashboard calls (it runs older CoC). */
    outdated: boolean;
    /** True when the server did not answer at all (tunnel down, restarting, timed out). */
    unreachable?: boolean;
    /** True when the read timed out but the server is known to be alive (live stream or a recent answer): slow, not offline. */
    slow?: boolean;
}

/** Shown when an online server answers that it lacks the RPC or route we call. */
export const OUTDATED_SERVER_MESSAGE = 'This server runs an older CoC version. Update it to see its projects.';

/**
 * Turn a failed remote read into the text the projects section shows. Only a
 * missing RPC (Connect `unimplemented`, which a 404 also maps to) or a 404
 * route means "older server"; anything else shows the error itself.
 */
export function describeRemoteLoadError(
    error: unknown,
    serverLabel?: string,
    options: { alive?: boolean } = {},
): { message: string; outdated: boolean; unreachable?: boolean; slow?: boolean } {
    const status = (error as { status?: unknown } | null)?.status;
    const outdated = error instanceof ConnectError ? error.code === Code.Unimplemented : status === 404;
    if (outdated) {return { message: OUTDATED_SERVER_MESSAGE, outdated };}
    if (options.alive && isTimeoutError(error)) {
        return { message: `${serverLabel ?? 'This server'} is slow to answer`, outdated, slow: true };
    }
    if (isUnreachableError(error)) {
        return { message: serverLabel ? `Can't reach ${serverLabel}` : "Can't reach this server", outdated, unreachable: true };
    }
    const raw = error instanceof ConnectError ? error.rawMessage : error instanceof Error ? error.message : '';
    return { message: raw.trim() || 'Could not load projects', outdated };
}

/** A read that ran out of time, as opposed to one that was refused or dropped. */
export function isTimeoutError(error: unknown): boolean {
    if (error instanceof ConnectError) {return error.code === Code.DeadlineExceeded;}
    return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

/** True when the request never got an answer from the server (as opposed to an error the server sent). */
export function isUnreachableError(error: unknown): boolean {
    if (error instanceof ConnectError) {
        return error.code === Code.Unavailable || error.code === Code.DeadlineExceeded
            || (error.code === Code.Unknown && NETWORK_ERROR_TEXT.test(error.rawMessage));
    }
    const status = (error as { status?: unknown } | null)?.status;
    if (status === 502 || status === 503 || status === 504) {return true;}
    if (!(error instanceof Error)) {return false;}
    return error.name === 'AbortError' || error.name === 'TimeoutError'
        || NETWORK_ERROR_TEXT.test(error.message);
}

export interface AggregatedRemoteWorkspaces {
    sources: RemoteWorkspaceSource[];
    /** Flat list of all tagged remote workspaces across every source. */
    workspaces: RemoteWorkspaceInfo[];
    /** Flat list of every server's tagged repo-group virtual workspaces. (AC-02) */
    groupWorkspaces: RemoteWorkspaceInfo[];
    /** Merged git-info across all online sources, keyed by remote workspace id. */
    gitInfo: RemoteGitInfoMap;
    /** Non-fatal per-server problems (e.g. fetch failures) for surfacing/logging. */
    warnings: string[];
    /** Online servers whose list failed to load; their sections show the error and a Retry. */
    failures: RemoteSourceFailure[];
}

const EMPTY_AGGREGATE: AggregatedRemoteWorkspaces = {
    sources: [],
    workspaces: [],
    groupWorkspaces: [],
    gitInfo: {},
    warnings: [],
    failures: [],
};

/**
 * Last aggregated remote workspace list, published on every aggregation run.
 *
 * ReposContext is the reactive source of these rows, but code that runs OUTSIDE
 * the provider (App.tsx's `coc-open-markdown-review` handler, which lives above
 * `<ReposProvider>`) still has to resolve a remote workspace id to its
 * `rootPath`. This module-level snapshot is that non-React seam, mirroring what
 * `registerCloneBaseUrls` does for routing.
 */
let remoteWorkspaceSnapshot: RemoteWorkspaceInfo[] = [];
/** Last aggregated remote project (repo-group) rows; kept apart from repos. */
let remoteGroupWorkspaceSnapshot: RemoteWorkspaceInfo[] = [];

/** The most recently aggregated remote workspaces (empty when none/flag off). */
export function getRemoteWorkspacesSnapshot(): RemoteWorkspaceInfo[] {
    return remoteWorkspaceSnapshot;
}

/** The most recently aggregated remote projects (repo groups), online and cached. */
export function getRemoteGroupWorkspacesSnapshot(): RemoteWorkspaceInfo[] {
    return remoteGroupWorkspaceSnapshot;
}

/** True when a remote workspace (carries a `remote` marker / `baseUrl`). */
export function isRemoteWorkspace(workspace: unknown): workspace is RemoteWorkspaceInfo {
    return (
        typeof workspace === 'object' &&
        workspace !== null &&
        typeof (workspace as { baseUrl?: unknown }).baseUrl === 'string' &&
        typeof (workspace as { remote?: unknown }).remote === 'object' &&
        (workspace as { remote?: unknown }).remote !== null
    );
}

/** Optional connection + per-workspace queue enrichment for `tagRemoteWorkspaces`. */
export interface RemoteTagStatus {
    /** Raw connection state of the server (defaults to `offline` when omitted). */
    connection?: RemoteConnectionStatus;
    /** Remote queue status keyed by workspace id (missing ⇒ `idle`). */
    queueByWorkspace?: Record<string, RemoteQueueStatus>;
}

/**
 * Tag a server's raw workspace list with its remote marker. Pure: no I/O.
 * `offline` flags entries served from cache for an unreachable server. `status`
 * carries the AC-05 connection state and per-workspace remote queue status; when
 * omitted (e.g. cache path before queue is known) each row defaults to an
 * offline connection with an idle queue.
 */
export function tagRemoteWorkspaces(
    server: Pick<RemoteServer, 'id' | 'label' | 'serverIdentity'> & Partial<Pick<RemoteServer, 'kind'>>,
    baseUrl: string,
    workspaces: WorkspaceInfo[],
    offline: boolean,
    status: RemoteTagStatus = {},
): RemoteWorkspaceInfo[] {
    const serverLabel = server.label || server.id;
    const connection: RemoteConnectionStatus = status.connection ?? (offline ? 'offline' : 'online');
    return workspaces.map(workspace => ({
        ...workspace,
        baseUrl,
        remote: {
            baseUrl,
            serverId: server.id,
            ...(server.serverIdentity ? { serverIdentity: server.serverIdentity } : {}),
            serverLabel,
            ...(server.kind ? { serverKind: server.kind } : {}),
            cloneKey: buildRemoteCloneKey(server.id, workspace.id),
            offline,
            connection,
            queue: status.queueByWorkspace?.[workspace.id] ?? 'idle',
        },
    }));
}

/**
 * Derive a remote workspace's queue status from a GetQueue include_repos entry.
 * Mirrors the local clone-status precedence: paused > running > queued > idle.
 * Pure; tolerant of partial/legacy entries.
 */
export function remoteQueueStatusFromRepo(
    entry: { isPaused?: boolean; runningCount?: number; queuedCount?: number } | undefined,
): RemoteQueueStatus {
    if (!entry) return 'idle';
    if (entry.isPaused) return 'paused';
    if ((entry.runningCount ?? 0) > 0) return 'running';
    if ((entry.queuedCount ?? 0) > 0) return 'queued';
    return 'idle';
}

/**
 * Build the per-workspace remote queue map for one online server from its
 * `queue.repos()` response. The endpoint keys by `repoId`, which equals the
 * workspace id in this codebase (the local `repoQueueMap` is keyed the same way).
 */
function queueMapFromReposResponse(response: QueueReposResponse | undefined): Record<string, RemoteQueueStatus> {
    const map: Record<string, RemoteQueueStatus> = {};
    for (const entry of response?.repos ?? []) {
        map[entry.repoId] = remoteQueueStatusFromRepo(entry);
    }
    return map;
}

/** Whether a server is currently connected (online) with a reachable base URL. */
function isServerOnline(server: RemoteServer): server is RemoteServer & { effectiveUrl: string } {
    return server.status === 'online' && typeof server.effectiveUrl === 'string' && server.effectiveUrl.length > 0;
}


/**
 * Split a server's raw workspace list into the repo rows the grid shows and the
 * repo-group virtual workspaces the picker shows.
 *
 * Every other virtual workspace (the global workspace, My Work / My Life) is
 * dropped as before — only `group-<slug>` is rescued, because a remote group has
 * to be selectable in the dashboard's "Repo groups" section. (AC-02)
 */
export function splitRemoteWorkspaces(workspaces: WorkspaceInfo[]): {
    repos: WorkspaceInfo[];
    groups: WorkspaceInfo[];
} {
    const repos: WorkspaceInfo[] = [];
    const groups: WorkspaceInfo[] = [];
    for (const workspace of workspaces) {
        if (isRepoGroupWorkspaceId(workspace.id)) {
            groups.push(workspace);
        } else if (!workspace.virtual) {
            repos.push(workspace);
        }
    }
    return { repos, groups };
}

/** Build an offline source from the last-known cache for a server, or null when nothing is cached. */
function offlineSourceFromCache(
    server: RemoteServer,
    cache: ReturnType<typeof loadRemoteWorkspaceCache>,
    asOffline = true,
): RemoteWorkspaceSource | null {
    const cached = cache[server.id];
    if (!cached || cached.workspaces.length === 0
        || (server.serverIdentity && cached.serverIdentity && server.serverIdentity !== cached.serverIdentity)) {
        return null;
    }
    // Prefer the server's current effectiveUrl, else the cached one used last time.
    const baseUrl = server.effectiveUrl || cached.baseUrl;
    // Preserve the real connection state so the dot can show CONNECTING (not just
    // OFFLINE) while a server is still coming up. No live queue for cached rows.
    const connection: RemoteConnectionStatus = server.status ?? 'offline';
    // Cached entries carry the server's repo groups too, so an offline server's
    // groups stay visible (greyed + read-only) instead of vanishing. (AC-04)
    const { repos, groups } = splitRemoteWorkspaces(cached.workspaces);
    // Cached rows retain their observed owner, even if the current probe has no identity.
    const cachedServer = { ...server, serverIdentity: cached.serverIdentity };
    return {
        serverId: server.id,
        ...(cached.serverIdentity ? { serverIdentity: cached.serverIdentity } : {}),
        serverLabel: server.label || server.id,
        baseUrl,
        online: false,
        workspaces: tagRemoteWorkspaces(cachedServer, baseUrl, repos, asOffline, { connection }),
        groupWorkspaces: tagRemoteWorkspaces(cachedServer, baseUrl, groups, asOffline, { connection }),
        gitInfo: {},
    };
}

interface SourceResult { source?: RemoteWorkspaceSource; warning?: string; failure?: RemoteSourceFailure }

/**
 * Fetch + tag one online server's workspaces (and git-info batch) directly at
 * its effectiveUrl, and refresh its cache entry. On failure, fall back to the
 * cached (offline-flagged) list so a transient error never drops the server.
 */
async function loadOnlineSource(
    server: RemoteServer & { effectiveUrl: string },
    cache: ReturnType<typeof loadRemoteWorkspaceCache>,
    includeGit: boolean,
): Promise<SourceResult> {
    const serverLabel = server.label || server.id;
    const baseUrl = server.effectiveUrl;
    try {
        const remoteClient = new CocClient({ baseUrl: dashboardRemoteBaseUrl(baseUrl, globalThis.location?.origin), fetch, timeoutMs: 15_000 });
        const rawWorkspaces = await listWorkspaceRows(remoteClient);
        markRemoteAnswered(server.id);
        // Repo-group virtual workspaces are kept aside: they get no git-info,
        // no queue row, but they DO get tagged + cached
        // so the picker can list and route them. (AC-02)
        const { repos: visible, groups: groupRows } = splitRemoteWorkspaces(rawWorkspaces);
        const gitInfo: RemoteGitInfoMap = includeGit && visible.length > 0
            ? (await listRepoGit(remoteClient, visible.map(ws => ws.id), { trigger: 'remote-topology-load' }))
            : {};

        // Remote queue status (AC-05) for the status dot. Resilient: a queue
        // fetch failure must never drop the server — fall back to an idle map.
        let queueByWorkspace: Record<string, RemoteQueueStatus> = {};
        try {
            queueByWorkspace = queueMapFromReposResponse(await readQueueRepos(remoteClient));
        } catch {
            queueByWorkspace = {};
        }

        // Persist the raw (untagged) list so a later offline load can re-tag it.
        saveRemoteWorkspaceCacheEntry(server.id, {
            baseUrl, serverIdentity: server.serverIdentity, workspaces: [...visible, ...groupRows],
        });

        return {
            source: {
                serverId: server.id,
                ...(server.serverIdentity ? { serverIdentity: server.serverIdentity } : {}),
                serverLabel,
                baseUrl,
                online: true,
                workspaces: tagRemoteWorkspaces(server, baseUrl, visible, false, {
                    connection: 'online',
                    queueByWorkspace,
                }),
                groupWorkspaces: tagRemoteWorkspaces(server, baseUrl, groupRows, false, {
                    connection: 'online',
                }),
                gitInfo,
            },
        };
    } catch (error) {
        // A slow answer from a server with a live stream, or one that answered lately, is not an outage.
        const alive = getRemoteSocketState(baseUrl) === 'open' || remoteAnsweredRecently(server.id);
        const described = describeRemoteLoadError(error, serverLabel, { alive });
        // A server that does not answer shows its last known projects as offline.
        const offline = offlineSourceFromCache(described.unreachable ? { ...server, status: 'offline' } : server, cache, !described.slow);
        const reason = error instanceof Error ? error.message : 'failed to load remote workspaces';
        // The server is online, so its section must stay visible and say why it is empty or stale.
        const failure: RemoteSourceFailure = { serverId: server.id, serverLabel, baseUrl, ...described };
        if (offline) {
            return { source: offline, warning: `${serverLabel}: ${reason} (showing cached)`, failure };
        }
        return { warning: `${serverLabel}: ${reason}`, failure };
    }
}

/** One small request to a server that did not answer; true once it does. Used to decide when to reload everything. */
export function probeRemoteServer(baseUrl: string): Promise<boolean> {
    return probeHealth(`${dashboardRemoteBaseUrl(baseUrl, globalThis.location?.origin)}/api/health`);
}

/**
 * Aggregate remote workspaces across all configured servers.
 *
 * Online servers are fetched live (and cached); offline/unreachable servers
 * yield their last-known cached entries flagged `offline`.
 */
export async function aggregateRemoteWorkspaces(options: { includeGit?: boolean } = {}): Promise<AggregatedRemoteWorkspaces> {
    let servers: RemoteServer[];
    try {
        servers = await fetchRemoteServers();
    } catch {
        // Registry unavailable: nothing to aggregate. Local flow is unaffected.
        registerCloneBaseUrls([]);
        remoteWorkspaceSnapshot = [];
        remoteGroupWorkspaceSnapshot = [];
        return EMPTY_AGGREGATE;
    }

    const cache = loadRemoteWorkspaceCache();

    const results = await Promise.all(servers.map(async (server): Promise<SourceResult> => {
        if (isServerOnline(server)) {
            return loadOnlineSource(server, cache, options.includeGit !== false);
        }
        const offline = offlineSourceFromCache(server, cache);
        return offline ? { source: offline } : {};
    }));

    const sources = results.flatMap(result => (result.source ? [result.source] : []));
    const warnings = results.flatMap(result => (result.warning ? [result.warning] : []));
    const failures = results.flatMap(result => (result.failure ? [result.failure] : []));
    // Tell the status dots which servers answered; the registry may lag behind a dropped tunnel.
    servers.forEach((server, index) => {
        if (isServerOnline(server)) {setRemoteReachability(server.id, !results[index].failure?.unreachable);}
    });

    const workspaces: RemoteWorkspaceInfo[] = [];
    const groupWorkspaces: RemoteWorkspaceInfo[] = [];
    const gitInfo: RemoteGitInfoMap = {};
    for (const source of sources) {
        workspaces.push(...source.workspaces);
        groupWorkspaces.push(...(source.groupWorkspaces ?? []));
        for (const workspace of source.workspaces) {
            const cloneKey = workspace.remote.cloneKey ?? buildRemoteCloneKey(workspace.remote.serverId, workspace.id);
            if (!Object.prototype.hasOwnProperty.call(source.gitInfo, workspace.id)) {
                continue;
            }
            const info = source.gitInfo[workspace.id] ?? null;
            gitInfo[cloneKey] = info;
            gitInfo[workspace.id] = info;
        }
    }

    // Publish the workspaceId → baseUrl lookup (AC-07) so non-React services and
    // hooks route a remote clone's per-clone REST/WS to its server. Full replace,
    // covering online AND cached/offline remote rows (an offline-selected clone
    // still resolves to its last-known baseUrl rather than silently hitting the
    // local server).
    // Remote GROUPS are registered alongside repos so every workspace-scoped
    // request made from a remote group's view (chat list, submission, tabs) routes
    // to the server the group lives on. (AC-02/AC-03)
    registerCloneBaseUrls([...workspaces, ...groupWorkspaces].map(ws => ({
        workspaceId: ws.id,
        serverId: ws.remote.serverId,
        cloneKey: ws.remote.cloneKey,
        baseUrl: ws.baseUrl,
    })));

    // Publish the same list for non-React resolution (see the snapshot doc above).
    remoteWorkspaceSnapshot = workspaces;
    remoteGroupWorkspaceSnapshot = groupWorkspaces;

    return { sources, workspaces, groupWorkspaces, gitInfo, warnings, failures };
}
