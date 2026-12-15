import { ConnectError } from '@connectrpc/connect';
import { fetchRemoteServers, getServerHealth } from '../utils/serverRegistry';
import { CocApiError, CocNetworkError } from '@plusplusoneplusplus/coc-client';
import { type AIProcessStatus, type BrowseWorkspaceFoldersResponse, type DiscoverWorkspacesResponse, type GitInfoBatchResponse, type GitInfoResponse, type GlobalPreferences, type ProcessSummariesResponse, type QueueReposResponse, type RegisterWorkspaceRequest, type RemoteServer, type WorkspaceInfo, type WorkspacesResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { getCocClientForWorkspace } from './cloneRegistry';
import { getCocClientFor, getSpaCocClient } from '../api/cocClient';
import { isContainerMode, getRawApiBase } from '../utils/config';
import { CocClient } from '@plusplusoneplusplus/coc-client';
import { getUserPreferences, patchUserPreferences } from '../api/settings';
import { chatReads } from '../api/chatReads';
import { queueApi } from '../api/queue';
import { repoGitApi } from '../api/repoGit';
import { gitApi } from '../api/git';
import { serverFiles } from '../api/files';
import { workspacesApi } from '../api/workspaces';

export async function listWorkspaces(): Promise<WorkspaceInfo[]> {
    // In container mode, always fetch the aggregated workspace list from the
    // container-level endpoint (no agent prefix) regardless of which agent is active.
    if (isContainerMode()) {
        const rawBase = getRawApiBase();
        // coccontainer's own aggregated list (not an agent RPC).
        const response = await fetch(`${rawBase}/workspaces`);
        if (!response.ok) {
            throw new CocApiError({ message: `CoC API request failed: ${response.status}`, status: response.status, statusText: response.statusText, url: `${rawBase}/workspaces` });
        }
        return normalizeWorkspacesResponse(await response.json() as WorkspacesResponse);
    }
    const response = await workspacesApi(getSpaCocClient()).list();
    return normalizeWorkspacesResponse(response as WorkspacesResponse);
}

/**
 * Register a workspace in a CoC server's registry.
 *
 * `baseUrl` omitted → the page-origin server, exactly as before. Pass an online
 * remote server's `effectiveUrl` to register on THAT box instead: the remote
 * resolves `rootPath` against its own filesystem and computes the workspace id
 * itself, so ids stay server-authoritative.
 */
export function registerWorkspace(request: RegisterWorkspaceRequest, baseUrl?: string): Promise<WorkspaceInfo> {
    return workspacesApi(getCocClientFor(baseUrl)).register(request) as Promise<WorkspaceInfo>;
}

export function updateWorkspace(workspaceId: string, updates: Partial<Omit<WorkspaceInfo, 'id'>>): Promise<{ workspace: WorkspaceInfo }> {
    return workspacesApi(getSpaCocClient()).update(workspaceId, updates) as Promise<{ workspace: WorkspaceInfo }>;
}

/**
 * Unregister a workspace from the CoC server that owns it.
 *
 * A remote (agent-hosted) workspace lives on another CoC server, so the DELETE
 * has to go to that server's `<baseUrl>/api/workspaces/<id>` — the clone registry
 * resolves it. A local workspace is absent from the registry and falls through to
 * the default page-origin client, unchanged.
 */
export function removeWorkspace(workspaceId: string): Promise<void> {
    return workspacesApi(getCocClientForWorkspace(workspaceId)).delete(workspaceId);
}

/**
 * Scan a directory's direct children for git repos. `path` and the results are
 * resolved on whichever server `baseUrl` points at (page origin when omitted).
 */
export function discoverWorkspaces(path: string, baseUrl?: string): Promise<DiscoverWorkspacesResponse> {
    return workspacesApi(getCocClientFor(baseUrl)).discover(path) as Promise<DiscoverWorkspacesResponse>;
}

/**
 * List a directory's subfolders. Like {@link discoverWorkspaces}, `path` is
 * interpreted by the target server, so `~` expands to the REMOTE box's home
 * when a remote `baseUrl` is given.
 */
export function browseWorkspaceFolders(path: string, baseUrl?: string): Promise<BrowseWorkspaceFoldersResponse> {
    return serverFiles(getCocClientFor(baseUrl)).browseFolders(path);
}

export interface CloneRepositoryRequest {
    url: string;
    parentDir: string;
    /** Override the target folder name. Defaults to the name git derives from the URL. */
    dirName?: string;
}

export interface CloneRepositoryResponse {
    clonedPath: string;
}

/**
 * Clone a repository. Like {@link browseWorkspaceFolders}, `parentDir` is
 * interpreted by the target server, so a remote `baseUrl` runs `git clone` on
 * the REMOTE box's filesystem with that box's git credentials.
 */
export async function cloneRepository(
    request: CloneRepositoryRequest,
    baseUrl?: string,
): Promise<CloneRepositoryResponse> {
    // GitService Run{clone}; git's own error comes back as the Error message.
    return gitApi(getCocClientFor(baseUrl)).cloneRepository(request);
}

export function getWorkspaceGitInfo(workspaceId: string): Promise<GitInfoResponse> {
    return repoGitApi(getCocClientForWorkspace(workspaceId)).gitInfo(workspaceId);
}

export function getWorkspaceGitInfoBatch(workspaceIds: string[], signal?: AbortSignal, trigger = 'initial-topology-load'): Promise<GitInfoBatchResponse> {
    return repoGitApi(getSpaCocClient()).gitInfoBatch(workspaceIds, { signal, trigger });
}

export interface RemoteWorkspaceTargetSource {
    server: RemoteServer;
    workspaces: WorkspaceInfo[];
    gitInfoResults: Record<string, GitInfoResponse | null>;
}

export interface RemoteWorkspaceTargetSourcesResult {
    sources: RemoteWorkspaceTargetSource[];
    warnings: string[];
}

export async function listRemoteWorkspaceTargetSources(): Promise<RemoteWorkspaceTargetSourcesResult> {
    const servers = await fetchRemoteServers();
    const results = await Promise.all(servers.map(loadRemoteWorkspaceTargetSource));
    return {
        sources: results.flatMap(result => result.source ? [result.source] : []),
        warnings: results.flatMap(result => result.warning ? [result.warning] : []),
    };
}

async function loadRemoteWorkspaceTargetSource(server: RemoteServer): Promise<{ source?: RemoteWorkspaceTargetSource; warning?: string }> {
    const serverLabel = server.label || server.id;
    try {
        const health = await getServerHealth(server);
        if (health.status !== 'online' || !health.effectiveUrl) {
            return { warning: `${serverLabel}: ${health.error || 'remote CoC is offline'}` };
        }

        const remoteClient = new CocClient({
            baseUrl: health.effectiveUrl,
            fetch,
            timeoutMs: 15_000,
        });
        const workspaces = normalizeWorkspacesResponse(await workspacesApi(remoteClient).list() as WorkspacesResponse);
        const gitInfoResults = workspaces.length > 0
            ? (await repoGitApi(remoteClient).gitInfoBatch(workspaces.map(workspace => workspace.id))).results ?? {}
            : {};

        return {
            source: {
                server: {
                    ...server,
                    effectiveUrl: health.effectiveUrl,
                    status: 'online',
                },
                workspaces,
                gitInfoResults,
            },
        };
    } catch (error) {
        return { warning: `${serverLabel}: ${getRepositoryApiErrorMessage(error, 'failed to load remote workspaces')}` };
    }
}

/** Newest chats seeded into the page-load process index. */
export const PROCESS_INDEX_RECENT_LIMIT = 300;
/** Statuses whose chats are always seeded, however old (live indicators). */
const PROCESS_INDEX_ACTIVE_STATUSES: AIProcessStatus[] = ['running', 'queued', 'cancelling'];
const PROCESS_INDEX_ACTIVE_LIMIT = 1000;

/**
 * Seed for the global process index: the newest chats plus every active one.
 *
 * Page load used to read 5,000 summaries (4.8 MB, 2-9 s on a large remote
 * database) though its readers only need recent and live chats: title and
 * preview merges, awaiting-input and compacting indicators. Older chats join
 * the index through `process-updated` events when they change.
 */
export async function listProcessSummaries(): Promise<ProcessSummariesResponse> {
    const reads = chatReads(getSpaCocClient());
    const [recent, active] = await Promise.all([
        reads.summaries({ limit: PROCESS_INDEX_RECENT_LIMIT }),
        reads.summaries({ status: PROCESS_INDEX_ACTIVE_STATUSES, limit: PROCESS_INDEX_ACTIVE_LIMIT }).catch(() => null),
    ]);
    if (!active?.summaries?.length) return recent;
    const seen = new Set(recent.summaries.map(summary => summary.id));
    const extra = active.summaries.filter(summary => !seen.has(summary.id));
    return extra.length === 0 ? recent : { ...recent, summaries: [...recent.summaries, ...extra] };
}

export function listQueueRepos(): Promise<QueueReposResponse> {
    return queueApi(getSpaCocClient()).repos();
}

export function getGlobalPreferences(): Promise<GlobalPreferences> {
    return getUserPreferences();
}

export function updateGlobalPreferences(preferences: GlobalPreferences): Promise<GlobalPreferences> {
    return patchUserPreferences(preferences);
}

export function getRepositoryApiErrorMessage(error: unknown, fallback: string, networkFallback = fallback): string {
    if (error instanceof CocApiError) {
        return error.message && !error.message.startsWith('CoC API request failed')
            ? error.message
            : fallback;
    }
    if (error instanceof CocNetworkError) {
        return networkFallback;
    }
    if (error instanceof ConnectError) {
        return error.rawMessage || fallback;
    }
    if (error instanceof Error) {
        return error.message || fallback;
    }
    return fallback;
}

function normalizeWorkspacesResponse(response: WorkspacesResponse | WorkspaceInfo[]): WorkspaceInfo[] {
    if (Array.isArray(response)) {
        return response;
    }
    return Array.isArray(response?.workspaces) ? response.workspaces : [];
}
