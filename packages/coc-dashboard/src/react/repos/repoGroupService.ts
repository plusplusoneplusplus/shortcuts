/**
 * Client wrappers for the repo-group REST endpoints (`/api/repo-groups`).
 *
 * A repo group is a virtual workspace referencing already-registered repo
 * workspaces; membership is validated server-side against the workspace
 * registry, so these wrappers only ever send workspace IDs — never paths.
 *
 * Every call takes an optional `baseUrl`: omit it for a group that lives in the
 * local server's registry, or pass an online remote server's `effectiveUrl` to
 * create/read/mutate a group in THAT server's registry. There is no dashboard
 * proxy route — the request goes straight to the remote CoC server, the same way
 * remote workspace aggregation and clone routing already talk to it. A group's
 * members are always ids from the one server that owns the group.
 */
import { fetchRemoteServers } from '../utils/serverRegistry';
import type {
    SandboxApplyResult,
    SandboxApplyResponse,
    CocRequestOptions,
    ExplorerContentSearchOptions,
    ExplorerRepoGroupContentSearchResponse,
    ExplorerRepoGroupSearchResponse,
    ExplorerSearchOptions,
    ProjectRunOn,
    ProjectSandboxSetup,
    RemoteProjectChat,
    RemoteProjectChatResponse,
    RemoteProjectChatsResponse,
    StartRemoteProjectChatRequest,
    RemoteServer,
    RepoGroupChatFeedQuery,
    RepoGroupChatFeedResponse,
    WorkspaceInfo,
} from '@plusplusoneplusplus/coc-client';
import { getCocClientFor, getSpaCocClient } from '../api/cocClient';
import type { ResolvedComposerAiSelection } from '../utils/providerSelection';

/** A group member as resolved against the live workspace registry. */
export interface RepoGroupMember {
    workspaceId: string;
    /** True when the member cannot currently be used for context injection. */
    stale: boolean;
    /** Why the member is stale; absent for live members. */
    staleReason?: 'workspace-removed' | 'path-missing';
    /** Registry workspace name; absent when the workspace was removed. */
    name?: string;
    /** Registry absolute root path; absent when the workspace was removed. */
    rootPath?: string;
    /**
     * Free-form note about this repo's role in THIS group; absent when unset.
     * Scoped to the membership, so the same repo can read differently in another
     * group. The server appends it to the member listing it injects into chats.
     */
    description?: string;
    /** Whether provider tools enforce this member root as read-only. */
    readOnly: boolean;
}

/** Max length of a member description, mirrored from the server. */
export const REPO_GROUP_DESCRIPTION_MAX_LENGTH = 280;

export interface RepoGroupDetails {
    id: string;
    name: string;
    members: RepoGroupMember[];
    /** Where this project's new chats run; absent = this computer. */
    runOn?: ProjectRunOn;
    /** The project's orchestrator chat (Projects look), once it has one. */
    orchestratorProcessId?: string;
    /** When the project was first shown in the Projects look; older finished chats count as resolved threads. */
    adoptedAt?: string;
    /** Per-thread Resolve / Reopen, keyed by thread id. */
    threadMarks?: Record<string, ProjectThreadMark>;
    /** How each member's fresh sandbox is prepared, keyed by member workspace id. */
    sandboxSetup?: Record<string, ProjectSandboxSetup>;
    /** Rules every chat in the project reads (project settings). */
    instructions?: string;
    /** Project files (relative to its files folder) named in every chat's context. */
    pinnedFiles?: string[];
    /** Default AI picks for the orchestrator and for threads (project settings). */
    models?: ProjectModels;
    /** Per-project usage-limit auto-retry; absent = the global Chat setting. */
    usageLimitAutoRetry?: boolean;
    /** True keeps member repos' chats in their repos; absent = they belong to the project. */
    memberChatsInRepos?: boolean;
    /** Saved environment (Settings > Sandboxes > Environments) every chat here uses. */
    environmentId?: string;
}

/** Longest project instructions, mirrored from the server. */
export const PROJECT_INSTRUCTIONS_MAX_LENGTH = 16_000;

export interface ProjectModels {
    orchestrator?: ResolvedComposerAiSelection;
    threads?: ResolvedComposerAiSelection;
}

export interface ProjectThreadMark {
    resolved: boolean;
    /** When it was marked: later activity reopens a resolved thread. */
    at: string;
}

export type ProjectThreadsState = Pick<RepoGroupDetails, 'adoptedAt' | 'threadMarks'>;

/** Stamp the project's adoptedAt (once), or resolve / reopen one thread. */
export function updateProjectThreads(
    groupId: string,
    body: { adopt: true } | { threadId: string; resolved: boolean },
    baseUrl?: string,
): Promise<ProjectThreadsState> {
    return getCocClientFor(baseUrl).request(`/repo-groups/${encodeURIComponent(groupId)}/threads`, { method: 'POST', body });
}

/** Sentinel server id for the dashboard's own (local) registry. */
export const LOCAL_REPO_GROUP_SERVER_ID = 'local';

/** One entry of the dialog's Server dropdown. */
export interface RepoGroupServerOption {
    /** `local`, or the remote server's registry id. */
    id: string;
    label: string;
    /** Absent for local; the remote server's effectiveUrl otherwise. */
    baseUrl?: string;
}

export const LOCAL_REPO_GROUP_SERVER: RepoGroupServerOption = {
    id: LOCAL_REPO_GROUP_SERVER_ID,
    label: 'Local',
};

function isOnline(server: RemoteServer): boolean {
    return server.status === 'online' && typeof server.effectiveUrl === 'string' && server.effectiveUrl.length > 0;
}

/**
 * Servers a group can be created on: Local first, then every remote server the
 * registry currently reports as ONLINE. Offline servers are never offered —
 * their groups stay read-only until they reconnect. A failing `/api/servers`
 * degrades to Local-only rather than blocking group creation.
 */
export async function listRepoGroupServerOptions(): Promise<RepoGroupServerOption[]> {
    let servers: RemoteServer[];
    try {
        servers = await fetchRemoteServers();
    } catch {
        return [LOCAL_REPO_GROUP_SERVER];
    }
    return [
        LOCAL_REPO_GROUP_SERVER,
        ...servers.filter(isOnline).map(server => ({
            id: server.id,
            label: server.label || server.id,
            baseUrl: server.effectiveUrl as string,
        })),
    ];
}

/** One member's result from `POST /api/repo-groups/:id/git/pull-all`, in member order. */
export interface RepoGroupPullResult {
    workspaceId: string;
    name?: string;
    outcome:
        | 'success'
        | 'failed'
        | 'failed-conflict'
        | 'skipped-dirty'
        | 'skipped-precheck-error'
        | 'skipped-in-flight'
        | 'skipped-in-progress'
        | 'skipped-stale';
    /** Detail for skips and failures; the stale reason for `skipped-stale`. */
    message?: string;
    /** On `success`: true when the pull moved HEAD, false when already up to date. */
    updated?: boolean;
}

/** Pull --rebase (current branch only) every live member on the group's owning server. */
export function pullAllRepoGroup(groupId: string, baseUrl?: string): Promise<{ results: RepoGroupPullResult[] }> {
    return getCocClientFor(baseUrl).request(`/repo-groups/${encodeURIComponent(groupId)}/git/pull-all`, { method: 'POST', body: {} });
}

export function createRepoGroup(request: { name: string; members: string[]; descriptions?: Record<string, string>; readOnly?: Record<string, boolean>; runOn?: ProjectRunOn | null }, baseUrl?: string): Promise<{ workspace: WorkspaceInfo; members: RepoGroupMember[] }> {
    return getCocClientFor(baseUrl).request('/repo-groups', { method: 'POST', body: request });
}

export function getRepoGroup(groupId: string, baseUrl?: string): Promise<RepoGroupDetails> {
    return getCocClientFor(baseUrl).request(`/repo-groups/${encodeURIComponent(groupId)}`);
}

/**
 * One page of the group's aggregated chat list (group-owned + every member's
 * chats), read from the group's OWNING server via `baseUrl`. Read-only: the
 * server never moves, merges or re-owns anything. List filters travel as
 * comma-joined values, which is what the endpoint parses.
 */
export function getRepoGroupChats(
    groupId: string,
    query: RepoGroupChatFeedQuery = {},
    baseUrl?: string,
    signal?: AbortSignal,
): Promise<RepoGroupChatFeedResponse> {
    const params: Record<string, string | number> = {};
    if (query.limit !== undefined) params.limit = query.limit;
    if (query.cursor) params.cursor = query.cursor;
    if (query.owners && query.owners.length > 0) params.owners = query.owners.join(',');
    if (query.statuses && query.statuses.length > 0) params.statuses = query.statuses.join(',');
    if (query.archived) params.archived = query.archived;
    if (query.type) params.type = query.type;
    if (query.q) params.q = query.q;
    return getCocClientFor(baseUrl).request(`/repo-groups/${encodeURIComponent(groupId)}/chats`, { query: params, signal });
}

export function searchRepoGroupFiles(
    groupId: string,
    query: string,
    options?: ExplorerSearchOptions & Pick<CocRequestOptions, 'signal'>,
    baseUrl?: string,
): Promise<ExplorerRepoGroupSearchResponse> {
    return getCocClientFor(baseUrl).explorer.searchRepoGroupFiles(groupId, query, options);
}

/**
 * One content query across every live member of a group.
 *
 * `baseUrl` selects the group's OWNING server, exactly as it does for
 * {@link searchRepoGroupFiles}: that server resolves membership fresh and fans
 * out. Member workspace ids in the answer are identity for opening a match, not
 * a transport choice, so an equal id on another host cannot capture the request.
 */
export function searchRepoGroupContent(
    groupId: string,
    query: string,
    options?: ExplorerContentSearchOptions & Pick<CocRequestOptions, 'signal'>,
    baseUrl?: string,
): Promise<ExplorerRepoGroupContentSearchResponse> {
    return getCocClientFor(baseUrl).explorer.searchRepoGroupContent(groupId, query, options);
}

/**
 * `descriptions` is a PARTIAL patch server-side: only the supplied workspace ids
 * change, an empty string clears one, and members left out keep their text — so
 * a single edited row can be sent on its own.
 *
 * `readOnly` patches the same way: only the supplied ids change, `false` clears
 * one (the server never persists a `false`), and members left out keep their
 * flag.
 */
export function updateRepoGroup(groupId: string, updates: {
    name?: string;
    members?: string[];
    descriptions?: Record<string, string>;
    readOnly?: Record<string, boolean>;
    /** `null` clears it (chats run on this computer again). */
    runOn?: ProjectRunOn | null;
    /** Per member; `null` clears that member's setup, members left out keep theirs. */
    sandboxSetup?: Record<string, ProjectSandboxSetup | null>;
    /** Projects look icon and color keys; `null` clears. */
    icon?: string | null;
    color?: string | null;
    /** Archive (hide) or unarchive the project; nothing is deleted. */
    archived?: boolean;
    /** Project settings; `null` clears each (a model role left out keeps its pick). */
    instructions?: string | null;
    models?: { orchestrator?: ResolvedComposerAiSelection | null; threads?: ResolvedComposerAiSelection | null };
    usageLimitAutoRetry?: boolean | null;
    memberChatsInRepos?: boolean;
    /** Saved environment id; `null` detaches it. */
    environmentId?: string | null;
}, baseUrl?: string, client = getCocClientFor(baseUrl)): Promise<RepoGroupDetails> {
    return client.request(`/repo-groups/${encodeURIComponent(groupId)}`, { method: 'PATCH', body: updates });
}

export function deleteRepoGroup(groupId: string, baseUrl?: string): Promise<void> {
    return getCocClientFor(baseUrl).request<void>(`/repo-groups/${encodeURIComponent(groupId)}`, { method: 'DELETE' });
}

/** A project's sandbox chats, from the server that owns the project (`baseUrl`; omit for this one). */
export async function listRemoteProjectChats(groupId: string, baseUrl?: string): Promise<RemoteProjectChat[]> {
    const res = await getCocClientFor(baseUrl).request<RemoteProjectChatsResponse>(`/repo-groups/${encodeURIComponent(groupId)}/remote-chats`);
    return res.chats ?? [];
}

/** Ask the project's remote to make a sandbox and start a chat in it. */
export async function startRemoteProjectChat(groupId: string, body: StartRemoteProjectChatRequest): Promise<RemoteProjectChat> {
    const res = await getSpaCocClient().request<RemoteProjectChatResponse>(`/repo-groups/${encodeURIComponent(groupId)}/remote-chats`, { method: 'POST', body });
    return res.chat;
}

/** Forget a remote chat link (the remote sandbox is left as is). */
export function forgetRemoteProjectChat(groupId: string, chatId: string): Promise<void> {
    return getSpaCocClient().request<void>(`/repo-groups/${encodeURIComponent(groupId)}/remote-chats/${encodeURIComponent(chatId)}`, { method: 'DELETE' });
}

/** Bring a local sandbox chat's commits into the project's own folders (squash by default). */
export async function applySandboxChat(groupId: string, chatId: string, mode: 'squash' | 'merge' = 'squash'): Promise<SandboxApplyResult[]> {
    const res = await getSpaCocClient().request<SandboxApplyResponse>(
        `/repo-groups/${encodeURIComponent(groupId)}/remote-chats/${encodeURIComponent(chatId)}/apply`, { method: 'POST', body: { mode } });
    return res.results;
}
