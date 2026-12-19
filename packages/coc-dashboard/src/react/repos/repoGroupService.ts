/**
 * Client calls for repo groups (projects) over ProjectService, answering in
 * its proto types (a project is a `Project`, its members `Repo`s), plus the
 * group search, chat feed and Pull all routes.
 *
 * A repo group is a virtual workspace referencing already-registered repo
 * workspaces; membership is validated server-side against the workspace
 * registry, so these calls only ever send workspace IDs — never paths.
 *
 * Every call takes an optional `baseUrl`: omit it for a group that lives in the
 * local server's registry, or pass an online remote server's `effectiveUrl` to
 * create/read/mutate a group in THAT server's registry. There is no dashboard
 * proxy route — the request goes straight to the remote CoC server, the same way
 * remote workspace aggregation and clone routing already talk to it. A group's
 * members are always ids from the one server that owns the group.
 */
import type { MessageInitShape } from '@bufbuild/protobuf';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { fetchRemoteServers } from '../utils/serverRegistry';
import { readProjectChatFeed, searchProjectContent, searchProjectFiles } from './projectRpc';
import type { CocRequestOptions } from '../api/coc-client';
import type { ExplorerContentSearchOptions, ExplorerRepoGroupContentSearchResponse, ExplorerRepoGroupSearchResponse, ExplorerSearchOptions, RemoteServer, RepoGroupChatFeedQuery, RepoGroupChatFeedResponse } from '@plusplusoneplusplus/coc-shared/coc';
import {
    GitService, ProjectService, SandboxApplyMode, SandboxService,
    type CreateProjectRequestSchema, type Project, type ProjectSchema, type Repo, type RepoSchema, type SandboxApplyResult, type SandboxThread, type ThreadMark,
} from '@plusplusoneplusplus/coc-api';
import { createRpcClient, rpcTargetForBaseUrl, rpcTargetOf } from '../api/rpc';
import type { AttachmentPayload } from '../types/attachments';

/** Max length of a member description, mirrored from the server. */
export const REPO_GROUP_DESCRIPTION_MAX_LENGTH = 280;

/** Which project events notify: needsInput and projectChat default on, threads off. */
export const DEFAULT_PROJECT_NOTIFICATIONS = { needsInput: true, projectChat: true, threads: false };

/** Longest project instructions, mirrored from the server. */
export const PROJECT_INSTRUCTIONS_MAX_LENGTH = 16_000;

/** A Resolve / Reopen mark in ISO times. */
export interface ProjectThreadMark {
    resolved: boolean;
    /** When it was marked: later activity reopens a resolved thread. */
    at: string;
    /** An open thread set aside until this time ("Reminder set"). */
    remindAt?: string;
}

/** A project's adoptedAt cutoff and its per-thread marks. */
export type ProjectThreadsState = Partial<Pick<Project, 'adoptedAt' | 'threadMarks'>>;

/** A proto thread mark in ISO times. */
export function projectThreadMark(mark: ThreadMark | undefined): ProjectThreadMark | undefined {
    if (!mark) return undefined;
    return {
        resolved: mark.resolved,
        at: mark.markedAt ? timestampDate(mark.markedAt).toISOString() : '',
        ...(mark.remindAt ? { remindAt: timestampDate(mark.remindAt).toISOString() } : {}),
    };
}

/** A server's client (a workspace owner's), when the call goes through it rather than by base URL. */
type RpcOwner = Parameters<typeof rpcTargetOf>[0];

/** ProjectService on the server behind `client`, else behind `baseUrl` (omit for this one). */
export function projectRpc(baseUrl?: string, client?: RpcOwner) {
    return createRpcClient(ProjectService, client ? rpcTargetOf(client) : rpcTargetForBaseUrl(baseUrl));
}

/** Project fields to save; `paths` (proto field-mask names) says which. */
export type ProjectFields = Omit<Exclude<MessageInitShape<typeof ProjectSchema>, Project>, 'id' | '$typeName'>;

/** Save the named fields of a project; answers the saved project. */
export async function updateProject(groupId: string, fields: ProjectFields, paths: string[], baseUrl?: string, client?: RpcOwner): Promise<Project> {
    const { project } = await projectRpc(baseUrl, client).updateProject({ project: { ...fields, id: groupId }, updateMask: { paths } });
    return project!;
}

/**
 * The `repos` of an update: the membership in order, each with the note or
 * read-only flag to change (one left out keeps its saved value; an empty
 * note clears it).
 */
export function memberRepos(
    ids: readonly string[],
    patch: { descriptions?: Record<string, string>; readOnly?: Record<string, boolean> } = {},
): MessageInitShape<typeof RepoSchema>[] {
    return ids.map(id => ({
        id,
        ...(patch.descriptions && id in patch.descriptions ? { description: patch.descriptions[id] } : {}),
        ...(patch.readOnly && id in patch.readOnly ? { readOnly: patch.readOnly[id] } : {}),
    }));
}

/** Stamp the project's adoptedAt (once), or resolve / reopen one thread. */
export async function updateProjectThreads(
    groupId: string,
    body: { adopt: true } | { threadId: string; resolved: boolean; remindAt?: string },
    baseUrl?: string,
): Promise<ProjectThreadsState> {
    const project = 'threadId' in body
        ? await updateProject(groupId, { threadMarks: { [body.threadId]: {
            resolved: body.resolved,
            ...(body.remindAt ? { remindAt: timestampOf(body.remindAt) } : {}),
        } } }, ['thread_marks'], baseUrl)
        : await updateProject(groupId, {}, ['adopted_at'], baseUrl);
    return { adoptedAt: project.adoptedAt, threadMarks: project.threadMarks };
}

/**
 * Pin or unpin one of a project's sandbox threads (keyed by its Threads row
 * id, as thread marks are). Chats on the project's server pin on the chat.
 */
export async function setProjectThreadPinned(groupId: string, threadId: string, pinned: boolean, baseUrl?: string): Promise<void> {
    await updateProject(groupId, { pinnedThreads: { [threadId]: pinned ? { pinnedAt: timestampOf(new Date().toISOString()) } : {} } }, ['pinned_threads'], baseUrl);
}

function timestampOf(iso: string) {
    const ms = Date.parse(iso);
    return { seconds: BigInt(Math.floor(ms / 1000)), nanos: (ms % 1000) * 1_000_000 };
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

/** One member's Pull all result (GitService.Run `pull_all`), in member order. */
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
    return createRpcClient(GitService, rpcTargetForBaseUrl(baseUrl)).run({ repoId: groupId, op: { case: 'pullAll', value: {} } }).then(res => ({
        results: res.memberPulls.map(m => ({
            workspaceId: m.repoId,
            ...(m.name ? { name: m.name } : {}),
            outcome: m.outcome as RepoGroupPullResult['outcome'],
            ...(m.message ? { message: m.message } : {}),
            ...(m.updated !== undefined ? { updated: m.updated } : {}),
        })),
    }));
}

/** Create a project on the server behind `baseUrl`. */
export async function createRepoGroup(request: MessageInitShape<typeof CreateProjectRequestSchema>, baseUrl?: string): Promise<Project> {
    const { project } = await projectRpc(baseUrl).createProject(request);
    return project!;
}

/** A project with its members resolved against the live registry. */
export async function getRepoGroup(groupId: string, baseUrl?: string, client?: RpcOwner): Promise<Project> {
    const { project } = await projectRpc(baseUrl, client).getProject({ id: groupId });
    return project!;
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
    return readProjectChatFeed(groupId, query, baseUrl, signal);
}

export function searchRepoGroupFiles(
    groupId: string,
    query: string,
    options?: ExplorerSearchOptions & Pick<CocRequestOptions, 'signal'>,
    baseUrl?: string,
): Promise<ExplorerRepoGroupSearchResponse> {
    return searchProjectFiles(groupId, query, options, baseUrl);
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
    return searchProjectContent(groupId, query, options, baseUrl);
}

export async function deleteRepoGroup(groupId: string, baseUrl?: string): Promise<void> {
    await projectRpc(baseUrl).deleteProject({ id: groupId });
}

/** SandboxService on the server behind `baseUrl` (omit for this one). */
export function sandboxRpc(baseUrl?: string) {
    return createRpcClient(SandboxService, rpcTargetForBaseUrl(baseUrl));
}

/** How long a finished sandbox thread listing answers repeat reads (the Threads tab and the Inbox read on the same signal). */
export const SANDBOX_THREADS_REUSE_MS = 2_000;
const sandboxThreadReads = new Map<string, { at?: number; read: Promise<SandboxThread[]> }>();

/**
 * A project's sandbox threads, from the server that owns the project (`baseUrl`;
 * omit for this one). Callers share a read in flight and one that finished
 * under {@link SANDBOX_THREADS_REUSE_MS} ago; thread writes here drop it.
 */
export function listSandboxThreads(groupId: string, baseUrl?: string): Promise<SandboxThread[]> {
    const key = `${baseUrl ?? ''}\u0000${groupId}`;
    const cached = sandboxThreadReads.get(key);
    if (cached && (cached.at === undefined || Date.now() - cached.at < SANDBOX_THREADS_REUSE_MS)) return cached.read;
    const entry: { at?: number; read: Promise<SandboxThread[]> } = {
        read: sandboxRpc(baseUrl).listSandboxThreads({ projectId: groupId }).then(r => r.threads),
    };
    sandboxThreadReads.set(key, entry);
    entry.read.then(
        () => { entry.at = Date.now(); },
        () => { if (sandboxThreadReads.get(key) === entry) sandboxThreadReads.delete(key); },
    );
    return entry.read;
}

/** Forget one project's shared sandbox thread read (its server signalled a change), so the next listing asks again. */
export function forgetSandboxThreadRead(groupId: string, baseUrl?: string): void {
    sandboxThreadReads.delete(`${baseUrl ?? ''}\u0000${groupId}`);
}

/** Forget shared sandbox thread reads, so the next listing asks the server. */
export function resetSandboxThreadReads(): void {
    sandboxThreadReads.clear();
}

/** Ask the project's server to make a sandbox and start a thread in it. */
export async function startSandboxThread(groupId: string, body: { content: string; mode?: 'ask' | 'autopilot'; attachments?: AttachmentPayload[] }): Promise<SandboxThread> {
    try {
        const attachments = body.attachments?.map(attachment => ({
            name: attachment.name, mimeType: attachment.mimeType, sizeBytes: BigInt(attachment.size),
            data: Uint8Array.from(atob(attachment.dataUrl.split(',')[1]), c => c.charCodeAt(0)),
        }));
        const { thread } = await sandboxRpc().createSandboxThread({
            projectId: groupId, content: body.content, mode: body.mode ?? '',
            ...(attachments?.length ? { attachments } : {}),
        });
        return thread!;
    } finally {
        resetSandboxThreadReads();
    }
}

/** Start a lost thread again with the provider, model, mode and parent chat it first had; the server forgets the lost link. */
export async function restartSandboxThread(groupId: string, threadId: string): Promise<SandboxThread> {
    try {
        const { thread } = await sandboxRpc().restartSandboxThread({ projectId: groupId, id: threadId });
        return thread!;
    } finally {
        resetSandboxThreadReads();
    }
}

/** Forget a sandbox thread link (a deleted sandbox's chats are purged on its host). */
export async function forgetSandboxThread(groupId: string, threadId: string): Promise<void> {
    try {
        await sandboxRpc().deleteSandboxThread({ projectId: groupId, id: threadId });
    } finally {
        resetSandboxThreadReads();
    }
}

/** Bring a local sandbox thread's commits into the project's own folders (squash by default). */
export async function applySandboxThread(groupId: string, threadId: string, mode: 'squash' | 'merge' = 'squash'): Promise<SandboxApplyResult[]> {
    try {
        const { results } = await sandboxRpc().applySandboxThread({
            projectId: groupId, id: threadId, mode: mode === 'merge' ? SandboxApplyMode.MERGE : SandboxApplyMode.SQUASH,
        });
        return results;
    } finally {
        resetSandboxThreadReads();
    }
}
