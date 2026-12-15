import { ConnectError } from '@connectrpc/connect';
import { fetchRemoteServers, getServerHealth } from '../utils/serverRegistry';
import { CocApiError, CocNetworkError } from '../api/coc-client';
import { type AIProcessStatus, type BrowseWorkspaceFoldersResponse, type DiscoverWorkspacesResponse, type GlobalPreferences, type ProcessSummariesResponse, type QueueReposResponse, type RegisterWorkspaceRequest, type RemoteServer, type WorkspaceInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { getCocClientForWorkspace } from './cloneRegistry';
import { getCocClientFor, getSpaCocClient } from '../api/cocClient';
import { CocClient } from '../api/coc-client';
import { getUserPreferences, patchUserPreferences } from '../api/settings';
import { chatReads } from '../api/chatReads';
import { readQueueRepos } from '../queue/queueRpc';
import { getRepoGit, listRepoGit, type RepoGit } from './repoGitRead';
import { gitService } from '../features/git/gitService';
import { serverFiles } from '../features/repo-detail/explorer/repoFiles';
import { listWorkspaceRows, listWorkspaceRowsWithPlanCounts, repoClient, workspaceInfoFromRepo } from './projectRepos';

export async function listWorkspaces(): Promise<WorkspaceInfo[]> {
    return listWorkspaceRows(getSpaCocClient());
}

/** The page server's workspaces with each repo's Plans count, in one call. */
export async function listWorkspacesWithPlanCounts(): Promise<{ workspaces: WorkspaceInfo[]; planCounts: Record<string, number> }> {
    return listWorkspaceRowsWithPlanCounts(getSpaCocClient());
}

/**
 * Register a workspace in a CoC server's registry.
 *
 * `baseUrl` omitted → the page-origin server, exactly as before. Pass an online
 * remote server's `effectiveUrl` to register on THAT box instead: the remote
 * resolves `rootPath` against its own filesystem and computes the workspace id
 * itself, so ids stay server-authoritative.
 */
export async function registerWorkspace(request: RegisterWorkspaceRequest, baseUrl?: string): Promise<WorkspaceInfo> {
    const { repo } = await repoClient(getCocClientFor(baseUrl)).createRepo({
        rootPath: request.rootPath ?? '', name: request.name ?? '', color: request.color ?? '', remoteUrl: request.remoteUrl ?? '', id: request.id ?? '',
    });
    return workspaceInfoFromRepo(repo!);
}

const UPDATE_MASK = { name: 'name', color: 'color', rootPath: 'root_path', remoteUrl: 'remote_url', description: 'description' } as const;
type WorkspaceUpdates = Partial<Record<keyof typeof UPDATE_MASK, string>>;

/** Change a workspace's name, color, folder, remote URL or description; only the fields given change. */
export async function updateWorkspace(workspaceId: string, updates: WorkspaceUpdates, client: Pick<CocClient, 'options'> = getSpaCocClient()): Promise<WorkspaceInfo> {
    const fields = (Object.keys(UPDATE_MASK) as (keyof typeof UPDATE_MASK)[]).filter(k => updates[k] !== undefined);
    const { repo } = await repoClient(client).updateRepo({
        repo: { id: workspaceId, ...Object.fromEntries(fields.map(k => [k, updates[k]])) },
        updateMask: { paths: fields.map(k => UPDATE_MASK[k]) },
    });
    return workspaceInfoFromRepo(repo!);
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
    return repoClient(getCocClientForWorkspace(workspaceId)).deleteRepo({ id: workspaceId }).then(() => undefined);
}

/**
 * Scan a directory's direct children for git repos. `path` and the results are
 * resolved on whichever server `baseUrl` points at (page origin when omitted).
 */
export async function discoverWorkspaces(path: string, baseUrl?: string): Promise<DiscoverWorkspacesResponse> {
    const { repos } = await repoClient(getCocClientFor(baseUrl)).listRepos({ discoverPath: path });
    return { repos: repos.map(r => ({ path: r.rootPath, name: r.name })) };
}

/**
 * List a directory's subfolders. Like {@link discoverWorkspaces}, `path` is
 * interpreted by the target server, so `~` expands to the REMOTE box's home
 * when a remote `baseUrl` is given.
 */
export async function browseWorkspaceFolders(path: string, baseUrl?: string): Promise<BrowseWorkspaceFoldersResponse> {
    const res = await serverFiles(getCocClientFor(baseUrl)).listFolders(path);
    return {
        path: res.rootPath,
        parent: res.parent || null,
        entries: res.files.map(f => ({ name: f.name, type: 'directory' as const, isGitRepo: f.isGitRepo })),
        ...(res.drives.length ? { drives: res.drives } : {}),
        ...(res.browseRoots.length ? { browseRoots: res.browseRoots.map(r => ({ label: r.label, path: r.path })) } : {}),
    };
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
    const r = await gitService(getCocClientFor(baseUrl)).run({
        repoId: '',
        op: { case: 'clone', value: { url: request.url, parentDir: request.parentDir, dirName: request.dirName ?? '' } },
    });
    return { clonedPath: r.clonedPath };
}

export function getWorkspaceGitInfo(workspaceId: string): Promise<RepoGit> {
    return getRepoGit(getCocClientForWorkspace(workspaceId), workspaceId);
}

export function getWorkspaceGitInfoBatch(workspaceIds: string[], signal?: AbortSignal, trigger = 'initial-topology-load'): Promise<Record<string, RepoGit | null>> {
    return listRepoGit(getSpaCocClient(), workspaceIds, { signal, trigger });
}

export interface RemoteWorkspaceTargetSource {
    server: RemoteServer;
    workspaces: WorkspaceInfo[];
    gitInfoResults: Record<string, RepoGit | null>;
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
        const workspaces = await listWorkspaceRows(remoteClient);
        const gitInfoResults = workspaces.length > 0
            ? (await listRepoGit(remoteClient, workspaces.map(workspace => workspace.id)))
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
    return readQueueRepos(getSpaCocClient());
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

