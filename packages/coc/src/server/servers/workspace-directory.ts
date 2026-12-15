import { stat } from 'node:fs/promises';
import { Code, ConnectError } from '@connectrpc/connect';
import { ChatService, createChatReadsFacade, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { BranchService } from '@plusplusoneplusplus/forge';
import { resolvePathForHostFilesystem } from '@plusplusoneplusplus/coc-core/platform';
import { remoteChatLaunchBody, remoteRalphLaunchBody } from '../delegation/remote-delegation-launch';

/**
 * Workspace directory — one listing of the repos and repo groups this server
 * can reach: its own registry plus every registered remote CoC server's.
 *
 * Remote repos are addressed by the dashboard's clone key
 * `remote:<serverId>:<workspaceId>` and fetched from each remote's own
 * ProjectService (ListRepos `all`, GetProject for group members) at its
 * effective base URL — the same REST surface the SPA's remote workspace
 * aggregation reads. Each remote gets a short per-request timeout; an
 * unreachable server never fails the listing and reports its last-known repos
 * (cached in memory) flagged `online: false`.
 *
 * Starting a chat on a remote uses that remote's normal ChatService.CreateChat (`task`) (or
 * `POST /api/ralph-launch`) with no local fallback.
 *
 * Output is deliberately minimal: names, IDs, server display name/kind and
 * reachability. No paths, URLs, hosts, tunnel IDs or credentials.
 */

import type { ChatProvider } from '../tasks/task-types';
import type { ProcessIndexEntry, ProcessStore } from '@plusplusoneplusplus/forge';
import { resolveModelForProvider } from '@plusplusoneplusplus/coc-agent-sdk';
import { toQueueProcessId } from '@plusplusoneplusplus/forge';
import { createCache, type CacheHandle } from '../cache';
import { isRepoGroupWorkspaceId, readRepoGroup } from '../workspaces/repo-group-workspace';
import type { RemoteServerKind, RemoteServerWithRuntime } from './remote-server-types';
import { resolveRecordedProvider } from '../processes/active-provider-session';

// ============================================================================
// Types
// ============================================================================

export type WorkspaceServerKind = 'local' | RemoteServerKind;

/** Display name used for this server in directory output and `name@server`. */
export const LOCAL_SERVER_NAME = 'local';

export interface WorkspaceDirectoryMember {
    id: string;
    name: string;
}

export interface WorkspaceDirectoryEntry {
    /** Local workspace ID, or `remote:<serverId>:<workspaceId>` for remote repos. */
    id: string;
    name: string;
    type: 'repo' | 'group';
    /** Server display name (`local` for this server). */
    server: string;
    serverKind: WorkspaceServerKind;
    online: boolean;
    /** Durable destination identity, separate from the connection alias. */
    serverIdentity?: string;
    /** Repo groups only. Member IDs use the same addressing as `id`. */
    members?: WorkspaceDirectoryMember[];
}

export interface WorkspaceDirectoryServer {
    /** Remote server id; absent for this server. */
    serverId?: string;
    server: string;
    serverKind: WorkspaceServerKind;
    online: boolean;
}

export interface WorkspaceDirectoryListing {
    entries: WorkspaceDirectoryEntry[];
    servers: WorkspaceDirectoryServer[];
}

export interface RemoteChatRequest {
    serverId: string;
    /** `queue` → ChatService.CreateChat (`task`); `ralph` → `POST /api/ralph-launch`. */
    kind: 'queue' | 'ralph';
    body: Record<string, unknown>;
    resultOrigin?: import('../delegation/remote-delegation-return').RemoteResultOrigin;
}

export interface RemoteChatResult {
    serverIdentity: string;
    /** Remote process id (queue-prefixed for queue tasks). */
    processId: string;
    /** Ralph only. */
    sessionId?: string;
    resultDelivery?: import('../llm-tools/send-to-conversation-tool').TrackedResultDelivery | import('../delegation/remote-delegation-return').UnavailableRemoteResult;
}

export interface RemoteChatPostRequest {
    serverId: string;
    workspaceId: string;
    /** Exact process ID on the destination; never a connection-qualified ID. */
    processId: string;
    content: string;
    mode?: 'ask' | 'autopilot';
    model?: string;
    effortTier?: 'very-low' | 'low' | 'medium' | 'high';
    deliveryMode?: 'immediate' | 'enqueue' | 'steer';
    /** Wire (`dataUrl`) attachments; the destination decodes them like composer uploads. Untracked sends only. */
    attachments?: import('../core/attachment-utils').AttachmentPayload[];
    resultOrigin?: import('../delegation/remote-delegation-return').RemoteResultOrigin;
}

export interface RemoteChatPostResult {
    serverIdentity: string;
    processId: string;
    /** -1 means buffered; the destination appends the user turn when it drains. */
    turnIndex: number;
    /** What the destination did with a plain follow-up: joined the running turn, or queued it. */
    delivery?: 'steered' | 'queued';
    resultDelivery?: import('../llm-tools/send-to-conversation-tool').TrackedResultDelivery | import('../delegation/remote-delegation-return').UnavailableRemoteResult;
}

export type RemoteChatDispatchState = 'not-started' | 'rejected' | 'uncertain';

/** Admission errors never imply that retrying execution is safe. */
export class RemoteChatAdmissionError extends Error {
    constructor(message: string, readonly dispatchState: RemoteChatDispatchState) {
        super(message);
        this.name = 'RemoteChatAdmissionError';
    }
}

/** One chat of a remote repo, as returned by the remote's `GET /api/processes`. */
export interface RemoteChatSummary {
    id: string;
    status?: string;
    title?: string;
    customTitle?: string;
    promptPreview?: string;
    /** ISO timestamps for the topic's relative age. */
    lastEventAt?: string;
    startTime?: string;
}

/** Internal read binding; never include endpoint details in tool output. */
export interface RemoteChatReadTarget {
    effectiveUrl: string;
    serverIdentity?: string;
}

export type WorkspaceGitSummary =
    | { state: 'clean' | 'dirty'; branch: string | null; detached?: true; ahead?: number; behind?: number }
    | { state: 'non-git' | 'unavailable' | 'unsupported' | 'offline' };

export interface WorkspaceGitTarget {
    id?: string;
    serverIdentity?: string;
    workspaceId?: string;
    online: boolean;
}

export interface WorkspaceDirectory {
    getGitSummary?(target: WorkspaceGitTarget, signal: AbortSignal): Promise<WorkspaceGitSummary>;
    list(): Promise<WorkspaceDirectoryListing>;
    isRemoteAutoProviderRoutingAvailable?(serverId: string): Promise<boolean>;
    validateRemoteProvider?(serverId: string, provider: ChatProvider): Promise<void>;
    /**
     * Most recent chats of one remote repo (remote store order). Throws
     * {@link RemoteServerOfflineError} when the server is unregistered or
     * unreachable, and a plain Error when it rejects the request.
     */
    listRemoteChats(serverId: string, workspaceId: string, limit: number): Promise<RemoteChatSummary[]>;
    /** Index-only metadata, bound to one endpoint/identity for the whole scan. */
    getRemoteChatSummaries?(serverId: string, workspaceId: string, filter: {
        limit: number; offset: number; since?: Date; until?: Date;
        serverIdentity?: string; target?: RemoteChatReadTarget;
    }): Promise<{ entries: ProcessIndexEntry[]; total: number; target: RemoteChatReadTarget }>;
    /** Start a chat on a remote server. Throws an Error with a model-facing message. */
    startRemoteChat(request: RemoteChatRequest): Promise<RemoteChatResult>;
    /** One follow-up through the destination's existing message-delivery API. */
    postRemoteChat?(request: RemoteChatPostRequest): Promise<RemoteChatPostResult>;
}

/** The slice of `RemoteServerRuntimeService` the directory needs. */
export interface RemoteServerSource {
    list(): RemoteServerWithRuntime[];
}

export interface WorkspaceDirectoryOptions {
    store: ProcessStore;
    serverIdentity?: string;
    dataDir?: string;
    remoteServers?: RemoteServerSource;
    /** Per-request timeout for listing calls. Default 4s. */
    listTimeoutMs?: number;
    /** Per-request timeout for starting a remote chat. Default 15s. */
    startTimeoutMs?: number;
    fetchImpl?: typeof fetch;
    /** Override the shared last-known remote cache (tests). */
    lastKnownCache?: CacheHandle<WorkspaceDirectoryEntry[]>;
    remoteResults?: Pick<import('../delegation/remote-delegation-return').RemoteDelegationReturn, 'dispatch'>;
}

// ============================================================================
// Clone keys (server-side mirror of the SPA's repos/cloneIdentity.ts)
// ============================================================================

const REMOTE_CLONE_KEY_PREFIX = 'remote:';

export function buildRemoteCloneKey(serverId: string, workspaceId: string): string {
    return `${REMOTE_CLONE_KEY_PREFIX}${encodeURIComponent(serverId)}:${encodeURIComponent(workspaceId)}`;
}

export function parseRemoteCloneKey(value: string | undefined): { serverId: string; workspaceId: string } | null {
    if (!value?.startsWith(REMOTE_CLONE_KEY_PREFIX)) return null;
    const encoded = value.slice(REMOTE_CLONE_KEY_PREFIX.length);
    const separator = encoded.indexOf(':');
    if (separator <= 0 || separator === encoded.length - 1) return null;
    try {
        const serverId = decodeURIComponent(encoded.slice(0, separator));
        const workspaceId = decodeURIComponent(encoded.slice(separator + 1));
        return serverId && workspaceId ? { serverId, workspaceId } : null;
    } catch {
        return null;
    }
}

/** Dashboard deep link to a chat; remote chats route through their clone key. */
export function buildChatOpenLink(workspaceSelectionId: string, processId: string): string {
    return `#repos/${encodeURIComponent(workspaceSelectionId)}/chats/${encodeURIComponent(processId)}`;
}

/** The stable Ralph session view, valid across every iteration of the session. */
export function buildRalphSessionOpenLink(workspaceSelectionId: string, sessionId: string): string {
    return `#repos/${encodeURIComponent(workspaceSelectionId)}/chats/ralph/${encodeURIComponent(sessionId)}`;
}

// ============================================================================
// Implementation
// ============================================================================

interface RawWorkspace {
    id: string;
    name?: string;
    virtual?: boolean;
    isGitRepo?: boolean;
}

const DEFAULT_LIST_TIMEOUT_MS = 4_000;
const DEFAULT_START_TIMEOUT_MS = 15_000;

// Last-known remote entries per server id, served while a server is unreachable.
// Module-level so per-turn local-only directories never allocate a handle.
let sharedLastKnown: CacheHandle<WorkspaceDirectoryEntry[]> | undefined;
function getSharedLastKnownCache(): CacheHandle<WorkspaceDirectoryEntry[]> {
    sharedLastKnown ??= createCache({ namespace: 'workspace-directory-remote-last-known', immutable: true, maxSize: 200 });
    return sharedLastKnown;
}

/** The remote answered with a non-2xx status; a server error can follow admission. */
class RemoteRejectedError extends Error {
    /** `connectCode` is set when the answer is a Connect RPC error (the RPC exists on that server). */
    constructor(message: string, readonly status: number, readonly connectCode?: string) { super(message); }
}

/** A 404 from a server that predates the RPC (no Connect error body): safe to use the old REST route instead. */
function isMissingRpc(err: unknown): boolean {
    return err instanceof RemoteRejectedError && err.status === 404 && !err.connectCode;
}

/** HTTP status of a Connect error code the remote sent on purpose (not a transport failure). */
const RPC_HTTP_STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400, [Code.Unauthenticated]: 401, [Code.PermissionDenied]: 403, [Code.NotFound]: 404,
    [Code.AlreadyExists]: 409, [Code.FailedPrecondition]: 412, [Code.Aborted]: 409, [Code.ResourceExhausted]: 429,
    [Code.Unimplemented]: 501, [Code.Internal]: 500,
};

/** The remote server has no reachable endpoint or did not answer in time. */
export class RemoteServerOfflineError extends Error {
    /** `detail` is for server-side logs only. */
    constructor(readonly server: string, detail?: string) {
        super(`Remote server "${server}" is offline${detail ? ` (${detail})` : ''}`);
    }
}

function serverName(server: RemoteServerWithRuntime): string {
    return server.label || server.id;
}

function isRemoteId(value: unknown): value is string {
    if (typeof value !== 'string' || !value.trim() || value.length > 512) return false;
    try {
        encodeURIComponent(value);
        return true;
    } catch {
        return false;
    }
}

export function createWorkspaceDirectory(options: WorkspaceDirectoryOptions): WorkspaceDirectory {
    const fetchImpl = options.fetchImpl ?? fetch;
    const listTimeoutMs = options.listTimeoutMs ?? DEFAULT_LIST_TIMEOUT_MS;
    const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    const lastKnown = options.lastKnownCache ?? getSharedLastKnownCache();

    /**
     * A remote repo's git summary over ProjectService.ListRepos (`git`), in the
     * old git-info shape; servers from before that answer without `git`, so
     * fall back to their git-info route.
     */
    async function readRemoteGitInfo(baseUrl: string, workspaceId: string, signal: AbortSignal): Promise<any> {
        const listed = await requestJson(`${baseUrl}/rpc/coc.v1.ProjectService/ListRepos`, listTimeoutMs, { method: 'POST', body: { ids: [workspaceId], git: true } }, signal);
        const repo = Array.isArray(listed?.repos) ? listed.repos.find((r: { id?: string }) => r?.id === workspaceId) : undefined;
        const git = repo?.git;
        if (!git || typeof git !== 'object') {
            return requestJson(`${baseUrl}/api/workspaces/${encodeURIComponent(workspaceId)}/git-info`, listTimeoutMs, undefined, signal);
        }
        if (git.error === true) {return undefined;}
        return {
            isGitRepo: git.isGitRepo === true,
            dirty: git.dirty === true,
            branch: typeof git.branch === 'string' && git.branch ? git.branch : null,
            detached: git.detached === true,
            upstream: typeof git.upstream === 'string' && git.upstream ? git.upstream : null,
            ahead: Number(git.ahead ?? 0),
            behind: Number(git.behind ?? 0),
        };
    }

    /**
     * A remote server's whole workspace list (repos, virtual and group rows) in
     * the old /api/workspaces row shape, over ProjectService.ListRepos `all`.
     * Servers from before that either reject `all` or ignore it (rows then lack
     * `copyPath`, which `all` always fills), so fall back to their REST list.
     */
    async function listRemoteWorkspaces(baseUrl: string, signal?: AbortSignal): Promise<RawWorkspace[]> {
        try {
            const body = await requestJson(`${baseUrl}/rpc/coc.v1.ProjectService/ListRepos`, listTimeoutMs, { method: 'POST', body: { all: true } }, signal);
            const repos: Array<RawWorkspace & { copyPath?: string }> = Array.isArray(body?.repos) ? body.repos : [];
            if (repos.length === 0 || typeof repos[0]?.copyPath === 'string') {
                // Connect JSON leaves out false fields; the REST rows always carried isGitRepo.
                return repos.map(r => ({ ...r, isGitRepo: r.isGitRepo === true }));
            }
        } catch (err) {
            signal?.throwIfAborted();
            if (!(err instanceof RemoteRejectedError)) throw err;
        }
        const legacy = await requestJson(`${baseUrl}/api/workspaces`, listTimeoutMs, undefined, signal);
        return Array.isArray(legacy?.workspaces) ? legacy.workspaces : Array.isArray(legacy) ? legacy : [];
    }

    /**
     * A remote server's provider statuses (only turned-on providers are listed
     * as enabled), over ProviderService; servers older than it answer the
     * `/api/agent-providers` route instead.
     */
    async function remoteProviderStatuses(baseUrl: string): Promise<Array<{ id: string; enabled?: boolean; available?: boolean }>> {
        try {
            const body = await requestJson(`${baseUrl}/rpc/coc.v1.ProviderService/ListProviders`, listTimeoutMs, { method: 'POST', body: { statusOnly: true } });
            return ((body?.providers ?? []) as Array<{ id: string; available?: boolean }>).map(p => ({ id: p.id, enabled: true, available: p.available === true }));
        } catch (err) {
            if (!(err instanceof RemoteRejectedError && err.status === 404)) throw err;
            const body = await requestJson(`${baseUrl}/api/agent-providers`, listTimeoutMs);
            return body?.providers ?? [];
        }
    }

    /** Whether a remote server can launch Ralph (ChatService.StartRalph capabilities; older servers: the capabilities route). */
    async function remoteRalphCapabilities(baseUrl: string): Promise<{ version?: number; grilling?: boolean } | undefined> {
        try {
            const body = await requestJson(`${baseUrl}/rpc/coc.v1.ChatService/StartRalph`, listTimeoutMs, { method: 'POST', body: { capabilities: {} } });
            return { version: body?.capabilities?.version, grilling: body?.capabilities?.grilling === true };
        } catch (err) {
            if (!isMissingRpc(err)) throw err;
            return requestJson(`${baseUrl}/api/ralph-launch/capabilities`, listTimeoutMs);
        }
    }

    /**
     * Launch Ralph on a remote server from the old REST launch body, over
     * ChatService.StartRalph; servers older than it (404) get the old
     * /api/ralph-launch route. Answers the old REST result shape.
     */
    async function remoteRalphLaunch(baseUrl: string, body: Record<string, unknown>): Promise<any> {
        const config = (body.config && typeof body.config === 'object' ? body.config : {}) as Record<string, unknown>;
        const text = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
        const ai = {
            provider: text(body.provider), model: text(config.model),
            reasoningEffort: text(config.reasoningEffort) ?? text(body.reasoningEffort),
            effortTier: text(config.effortTier) ?? text(body.effortTier),
            autoProviderRouting: body.autoProviderRouting === true || undefined,
        };
        const launch = {
            goalSpec: body.goalSpec, entryPoint: text(body.entryPoint), requestId: text(body.requestId),
            spawnedFromChatId: text(body.spawnedFromProcessId), repoId: text(body.workspaceId),
            folderPath: text(body.folderPath), workingDirectory: text(body.workingDirectory),
            ai, worktree: body.worktree && typeof body.worktree === 'object' ? body.worktree : undefined, title: text(body.title),
        };
        let res: any;
        try {
            res = await requestJson(`${baseUrl}/rpc/coc.v1.ChatService/StartRalph`, startTimeoutMs, { method: 'POST', body: { launch: JSON.parse(JSON.stringify(launch)) } });
        } catch (err) {
            // Only a server without the RPC (plain 404) gets the old route: any
            // Connect answer, 404 included, came from StartRalph itself.
            if (!isMissingRpc(err)) throw err;
            return requestJson(`${baseUrl}/api/ralph-launch`, startTimeoutMs, { method: 'POST', body });
        }
        return {
            processId: res?.chatId, sessionId: res?.sessionId,
            ...(res?.phase ? { phase: res.phase } : {}), ...(res?.repoId ? { workspaceId: res.repoId } : {}),
        };
    }

    /** The model (and effort) a remote server runs one effort tier on, over ProviderService or, on older servers, the effort-tiers route. */
    async function remoteEffortTier(baseUrl: string, provider: string, tierKey: string): Promise<{ model?: unknown; reasoningEffort?: string } | undefined> {
        try {
            const body = await requestJson(`${baseUrl}/rpc/coc.v1.ProviderService/GetEffortTiers`, listTimeoutMs, { method: 'POST', body: { provider } });
            const tier = Object.prototype.hasOwnProperty.call(body?.tiers ?? {}, tierKey) ? body.tiers[tierKey] : undefined;
            return tier ? { model: tier.model, ...(tier.effort ? { reasoningEffort: tier.effort } : {}) } : undefined;
        } catch (err) {
            if (!(err instanceof RemoteRejectedError && err.status === 404)) throw err;
            const tiers = await requestJson(`${baseUrl}/api/agent-providers/${encodeURIComponent(provider)}/effort-tiers`, listTimeoutMs);
            if (tiers?.provider !== provider || !Object.prototype.hasOwnProperty.call(tiers?.effortTiers ?? {}, tierKey)) return undefined;
            return tiers.effortTiers[tierKey];
        }
    }

    async function requestJson(
        url: string,
        timeoutMs: number,
        init?: { method: 'POST'; body: unknown },
        signal?: AbortSignal,
    ): Promise<any> {
        const controller = new AbortController();
        signal?.throwIfAborted();
        let rejectAbort: ((reason: unknown) => void) | undefined;
        const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
        const abort = () => { controller.abort(signal?.reason); rejectAbort?.(signal?.reason); };
        signal?.addEventListener('abort', abort, { once: true });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                controller.abort();
                reject(new Error(`timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            timer.unref?.();
        });
        try {
            const res = await Promise.race([
                fetchImpl(url, {
                    signal: controller.signal,
                    ...(init
                        ? { method: init.method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(init.body) }
                        : {}),
                }),
                timeout,
                aborted,
            ]);
            const text = await Promise.race([res.text(), timeout, aborted]);
            let body: any;
            try {
                body = text ? JSON.parse(text) : undefined;
            } catch {
                body = undefined;
            }
            if (!res.ok) {
                const message = typeof body?.error === 'string' && body.error ? body.error
                    : typeof body?.code === 'string' && typeof body?.message === 'string' && body.message ? body.message
                        : `HTTP ${res.status}`;
                throw new RemoteRejectedError(message, res.status, typeof body?.code === 'string' ? body.code : undefined);
            }
            return body;
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
        }
    }

    /** Chat reads on a remote's ChatService, each call cut off after `timeoutMs`; RPC errors throw as {@link RemoteRejectedError}. */
    function remoteChatReads(baseUrl: string, timeoutMs: number) {
        const timedFetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const timeout = AbortSignal.timeout(timeoutMs);
            return fetchImpl(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
        }) as typeof fetch;
        return createChatReadsFacade(createCocClient(ChatService, createCocTransport({ baseUrl, fetch: timedFetch })));
    }

    /** A remote RPC's refusal as the {@link RemoteRejectedError} the REST callers expect; transport failures pass through. */
    async function rejectedAsRest<T>(work: () => Promise<T>): Promise<T> {
        try {
            return await work();
        } catch (err) {
            const status = err instanceof ConnectError ? RPC_HTTP_STATUS[err.code] : undefined;
            if (status) throw new RemoteRejectedError((err as ConnectError).rawMessage || `HTTP ${status}`, status);
            throw err;
        }
    }

    function listLocal(workspaces: RawWorkspace[]): WorkspaceDirectoryEntry[] {
        const names = new Map(workspaces.map(ws => [ws.id, ws.name || ws.id]));
        const entries: WorkspaceDirectoryEntry[] = [];
        for (const ws of workspaces) {
            const base = { id: ws.id, name: ws.name || ws.id, server: LOCAL_SERVER_NAME, serverKind: 'local' as const, online: true };
            if (isRepoGroupWorkspaceId(ws.id)) {
                const file = options.dataDir ? readRepoGroup(options.dataDir, ws.id) : undefined;
                entries.push({
                    ...base,
                    type: 'group',
                    members: (file?.members ?? []).map(id => ({ id, name: names.get(id) ?? id })),
                });
            } else if (!ws.virtual) {
                entries.push({ ...base, type: 'repo' });
            }
        }
        return entries;
    }

    function assertCurrentTarget(serverId: string, target: RemoteChatReadTarget): void {
        const current = options.remoteServers?.list().find(server => server.id === serverId);
        if (!current || current.effectiveUrl !== target.effectiveUrl || current.serverIdentity !== target.serverIdentity) {
            throw new Error('Remote destination changed during discovery');
        }
    }

    async function listRemote(server: RemoteServerWithRuntime): Promise<WorkspaceDirectoryEntry[]> {
        const baseUrl = server.effectiveUrl;
        if (!baseUrl) throw new Error('no reachable endpoint');
        const workspaces = await listRemoteWorkspaces(baseUrl);
        const names = new Map(workspaces.map(ws => [ws.id, ws.name || ws.id]));
        const base = { server: serverName(server), serverKind: server.kind, online: true,
            ...(server.serverIdentity ? { serverIdentity: server.serverIdentity } : {}) };
        return Promise.all(workspaces
            .filter(ws => typeof ws?.id === 'string' && (isRepoGroupWorkspaceId(ws.id) || !ws.virtual))
            .map(async (ws): Promise<WorkspaceDirectoryEntry> => {
                const entry = { ...base, id: buildRemoteCloneKey(server.id, ws.id), name: ws.name || ws.id };
                if (!isRepoGroupWorkspaceId(ws.id)) return { ...entry, type: 'repo' };
                let memberIds: string[] = [];
                try {
                    // ProjectService.GetProject; peers from before it answer the old /api/repo-groups/:id.
                    let ids: unknown[];
                    try {
                        const res = await requestJson(`${baseUrl}/rpc/coc.v1.ProjectService/GetProject`, listTimeoutMs, { method: 'POST', body: { id: ws.id } });
                        ids = Array.isArray(res?.project?.repos) ? res.project.repos.map((r: { id?: unknown }) => r?.id) : [];
                    } catch {
                        const group = await requestJson(`${baseUrl}/api/repo-groups/${encodeURIComponent(ws.id)}`, listTimeoutMs);
                        ids = Array.isArray(group?.members) ? group.members.map((m: { workspaceId?: unknown }) => m?.workspaceId) : [];
                    }
                    memberIds = ids.filter((id: unknown): id is string => typeof id === 'string');
                } catch {
                    // Members are best-effort; the group itself stays listed.
                }
                return {
                    ...entry,
                    type: 'group',
                    members: memberIds.map(id => ({ id: buildRemoteCloneKey(server.id, id), name: names.get(id) ?? id })),
                };
            }));
    }

    return {
        async getGitSummary(target, signal) {
            if (!target.online) return { state: 'offline' };
            signal.throwIfAborted();
            if (target.id === undefined && !target.serverIdentity) return { state: 'unsupported' };
            const clone = parseRemoteCloneKey(target.id);
            const server = clone
                ? options.remoteServers?.list().find(s => s.id === clone.serverId)
                : target.id === undefined && target.serverIdentity !== options.serverIdentity
                    ? options.remoteServers?.list().find(s => s.serverIdentity === target.serverIdentity && !!s.effectiveUrl)
                    : undefined;
            const workspaceId = clone?.workspaceId ?? target.workspaceId ?? target.id;
            if (!workspaceId || isRepoGroupWorkspaceId(workspaceId)) return { state: 'unsupported' };
            if (clone || server || target.id === undefined && (!target.serverIdentity || target.serverIdentity !== options.serverIdentity)) {
                if (!server) return { state: 'unsupported' };
                if (target.serverIdentity && server.serverIdentity !== target.serverIdentity) return { state: 'unavailable' };
                if (!server.effectiveUrl) return { state: 'offline' };
                const binding = { effectiveUrl: server.effectiveUrl, serverIdentity: server.serverIdentity };
                try {
                    // The owning server's registry distinguishes non-Git from status read failures,
                    // including older git-info endpoints that encode a failed read as isGitRepo:false.
                    const rows = await listRemoteWorkspaces(binding.effectiveUrl, signal);
                    assertCurrentTarget(server.id, binding);
                    const ws = rows.find((row: RawWorkspace) => row.id === workspaceId);
                    if (!ws || ws.virtual) return { state: 'unavailable' };
                    if (ws.isGitRepo === false) return { state: 'non-git' };
                    const info = await readRemoteGitInfo(binding.effectiveUrl, workspaceId, signal);
                    assertCurrentTarget(server.id, binding);
                    signal.throwIfAborted();
                    if (info?.isGitRepo !== true || typeof info.dirty !== 'boolean'
                        || !(typeof info.branch === 'string' || info.branch === null)) return { state: 'unavailable' };
                    return {
                        state: info.dirty ? 'dirty' : 'clean', branch: info.detached === true ? null : info.branch,
                        ...(info.detached === true ? { detached: true as const } : {}),
                        ...(info.detached !== true && typeof info.upstream === 'string' && info.upstream
                            && Number.isSafeInteger(info.ahead) && info.ahead >= 0
                            && Number.isSafeInteger(info.behind) && info.behind >= 0
                            ? { ahead: info.ahead, behind: info.behind } : {}),
                    };
                } catch (err) {
                    signal.throwIfAborted();
                    return { state: err instanceof RemoteRejectedError && err.status === 404 ? 'unsupported' : 'unavailable' };
                }
            }
            const ws = (await options.store.getWorkspaces()).find(w => w.id === workspaceId);
            if (!ws?.rootPath || ws.virtual) return { state: 'unavailable' };
            try {
                if (!(await stat(resolvePathForHostFilesystem(ws.rootPath))).isDirectory()) return { state: 'unavailable' };
            } catch {
                return { state: 'unavailable' };
            }
            try {
                await stat(resolvePathForHostFilesystem(ws.rootPath, '.git'));
            } catch (err) {
                return { state: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'non-git' : 'unavailable' };
            }
            signal.throwIfAborted();
            const status = await new BranchService().getRepositoryStatus(ws.rootPath);
            signal.throwIfAborted();
            if (!status) return { state: 'unavailable' };
            return {
                state: status.dirty ? 'dirty' : 'clean', branch: status.isDetached ? null : status.branch,
                ...(status.isDetached ? { detached: true as const } : {}),
                ...(!status.isDetached && status.trackingBranch ? { ahead: status.ahead, behind: status.behind } : {}),
            };
        },
        async list() {
            const localWorkspaces = (await options.store.getWorkspaces()) as RawWorkspace[];
            const entries = listLocal(localWorkspaces);
            const servers: WorkspaceDirectoryServer[] = [{ server: LOCAL_SERVER_NAME, serverKind: 'local', online: true }];
            // Snapshot mutable runtime records before any remote I/O.
            const remotes = (options.remoteServers?.list() ?? []).map(server => ({ ...server }));
            const results = await Promise.all(remotes.map(async server => {
                try {
                    const remoteEntries = await listRemote(server);
                    assertCurrentTarget(server.id, { effectiveUrl: server.effectiveUrl!, serverIdentity: server.serverIdentity });
                    lastKnown.set(server.id, remoteEntries);
                    return { server, online: true, entries: remoteEntries };
                } catch {
                    const current = options.remoteServers?.list().find(candidate => candidate.id === server.id);
                    const cached = (lastKnown.get(server.id) ?? []).filter(entry => current
                        && (!current.serverIdentity || !entry.serverIdentity || current.serverIdentity === entry.serverIdentity));
                    return {
                        server,
                        online: false,
                        entries: cached.map(entry => ({ ...entry, server: serverName(server), online: false })),
                    };
                }
            }));
            for (const result of results) {
                servers.push({ serverId: result.server.id, server: serverName(result.server), serverKind: result.server.kind, online: result.online });
                entries.push(...result.entries);
            }
            return { entries, servers };
        },

        async getRemoteChatSummaries(serverId, workspaceId, filter) {
            const server = options.remoteServers?.list().find(s => s.id === serverId);
            if (!server?.effectiveUrl) throw new RemoteServerOfflineError(server ? serverName(server) : serverId);
            const target = { effectiveUrl: server.effectiveUrl, serverIdentity: server.serverIdentity };
            if ((filter.serverIdentity && filter.serverIdentity !== target.serverIdentity)
                || (filter.target && (filter.target.effectiveUrl !== target.effectiveUrl
                    || filter.target.serverIdentity !== target.serverIdentity))) {
                throw new Error('Remote destination changed during discovery');
            }
            const body: any = await rejectedAsRest(() => remoteChatReads(target.effectiveUrl, listTimeoutMs).summaries({
                workspace: workspaceId, type: 'chat', limit: filter.limit, offset: filter.offset,
                since: filter.since, until: filter.until,
            }));
            assertCurrentTarget(serverId, target);
            if (!Array.isArray(body?.summaries) || !Number.isSafeInteger(body.total) || body.total < 0
                || body.summaries.length > filter.limit
                || body.summaries.some((entry: ProcessIndexEntry) => !entry
                    || ['id', 'workspaceId', 'type', 'status', 'startTime', 'promptPreview']
                        .some(key => typeof (entry as unknown as Record<string, unknown>)[key] !== 'string')
                    || (entry.title !== undefined && typeof entry.title !== 'string')
                    || (entry.customTitle !== undefined && typeof entry.customTitle !== 'string'))) {
                throw new Error('Invalid remote chat summaries response');
            }
            // Preserve the raw page length for pagination; the caller verifies ownership.
            return { entries: body.summaries, total: body.total, target };
        },

        async listRemoteChats(serverId, workspaceId, limit) {
            const server = options.remoteServers?.list().find(s => s.id === serverId);
            if (!server?.effectiveUrl) throw new RemoteServerOfflineError(server ? serverName(server) : serverId);
            let body: any;
            try {
                body = await rejectedAsRest(() => remoteChatReads(server.effectiveUrl!, listTimeoutMs)
                    .summaries({ workspace: workspaceId, limit }));
            } catch (err) {
                if (err instanceof RemoteRejectedError) throw err;
                throw new RemoteServerOfflineError(serverName(server), err instanceof Error ? err.message : String(err));
            }
            const processes: any[] = Array.isArray(body?.summaries) ? body.summaries : [];
            return processes
                .filter(p => typeof p?.id === 'string' && p.workspaceId === workspaceId)
                .slice(0, limit)
                .map(p => ({
                    id: p.id,
                    ...(typeof p.status === 'string' ? { status: p.status } : {}),
                    ...(typeof p.title === 'string' ? { title: p.title } : {}),
                    ...(typeof p.customTitle === 'string' ? { customTitle: p.customTitle } : {}),
                    ...(typeof p.promptPreview === 'string' ? { promptPreview: p.promptPreview } : {}),
                    ...(typeof p.lastEventAt === 'string' ? { lastEventAt: p.lastEventAt } : {}),
                    ...(typeof p.startTime === 'string' ? { startTime: p.startTime } : {}),
                }));
        },

        async isRemoteAutoProviderRoutingAvailable(serverId) {
            const server = options.remoteServers?.list().find(s => s.id === serverId);
            if (!server?.effectiveUrl) {
                throw new RemoteServerOfflineError(server ? serverName(server) : serverId);
            }
            try {
                const config = await requestJson(`${server.effectiveUrl}/api/config/runtime`, listTimeoutMs);
                return config?.features?.autoAgentProviderRoutingEnabled === true;
            } catch (err) {
                // Older servers may lack the capability endpoint. Other HTTP or
                // transport failures do not prove that Auto is disabled.
                if (err instanceof RemoteRejectedError && err.status === 404) {
                    return false;
                }
                throw err;
            }
        },

        async validateRemoteProvider(serverId, provider) {
            const server = options.remoteServers?.list().find(s => s.id === serverId);
            if (!server?.effectiveUrl) {
                throw new RemoteServerOfflineError(server ? serverName(server) : serverId);
            }
            const status = (await remoteProviderStatuses(server.effectiveUrl)).find(p => p.id === provider);
            if (status?.enabled !== true || status?.available !== true) {
                throw new Error(`Provider '${provider}' is not available on remote server "${serverName(server)}".`);
            }
        },

        async startRemoteChat(request) {
            const server = options.remoteServers?.list().find(s => s.id === request.serverId);
            if (!server) {
                throw new RemoteChatAdmissionError(`Remote server '${request.serverId}' is not registered. Call list_workspaces to see available repos.`, 'not-started');
            }
            const label = serverName(server);
            if (!server.effectiveUrl) {
                throw new RemoteChatAdmissionError(`Remote server "${label}" is offline (no reachable endpoint). The chat was not started.`, 'not-started');
            }
            const target = { effectiveUrl: server.effectiveUrl, serverIdentity: server.serverIdentity };
            let serverIdentity: string;
            try {
                const health = await requestJson(`${target.effectiveUrl}/api/health`, listTimeoutMs);
                assertCurrentTarget(server.id, target);
                if (!isRemoteId(health?.serverIdentity)
                    || (target.serverIdentity && health.serverIdentity !== target.serverIdentity)) {
                    throw new Error('Server identity unavailable or replaced');
                }
                serverIdentity = health.serverIdentity;
            } catch {
                throw new RemoteChatAdmissionError('Remote owning server identity unavailable or replaced. The chat was not started.', 'not-started');
            }
            const grilling = request.kind === 'ralph' && request.body.entryPoint === 'grill';
            if (grilling) {
                try {
                    const capabilities = await remoteRalphCapabilities(target.effectiveUrl);
                    if (capabilities?.version !== 1 || capabilities?.grilling !== true) {
                        throw new Error('Native Ralph grilling is unsupported or disabled');
                    }
                } catch {
                    throw new RemoteChatAdmissionError(`Remote server "${label}" cannot admit native Ralph grilling. No launch was attempted.`, 'not-started');
                }
            }
            try {
                assertCurrentTarget(server.id, target);
            } catch {
                throw new RemoteChatAdmissionError('Remote destination changed before admission. The chat was not started.', 'not-started');
            }
            // ChatService.CreateChat over Connect's plain JSON POST: `task` is the queue body.
            const path = '/rpc/coc.v1.ChatService/CreateChat';
            let resultDelivery: import('../delegation/remote-delegation-return').UnavailableRemoteResult | undefined;
            if (request.resultOrigin && options.remoteResults) {
                const launch = request.kind === 'ralph' ? remoteRalphLaunchBody.parse({
                    goalSpec: request.body.goalSpec, entryPoint: request.body.entryPoint, title: request.body.title,
                    provider: request.body.provider, autoProviderRouting: request.body.autoProviderRouting, config: request.body.config,
                }) : remoteChatLaunchBody.parse({
                    content: (request.body.payload as Record<string, unknown>)?.prompt,
                    mode: (request.body.payload as Record<string, unknown>)?.mode,
                    priority: request.body.priority, title: request.body.displayName,
                    provider: (request.body.payload as Record<string, unknown>)?.provider,
                    autoProviderRouting: !!((request.body.payload as Record<string, unknown>)?.context as { autoProviderRouting?: unknown })?.autoProviderRouting,
                    config: request.body.config,
                });
                const tracked = await options.remoteResults.dispatch(request.serverId, {
                    version: 1, kind: request.kind === 'ralph' ? 'ralph' : 'launch',
                    workspaceId: String(request.body.workspaceId ?? (request.body.payload as Record<string, unknown>)?.workspaceId),
                    body: JSON.parse(JSON.stringify(launch)),
                }, request.resultOrigin, serverIdentity);
                if (tracked && !('unavailable' in tracked)) return tracked;
                resultDelivery = tracked?.unavailable;
            }
            let body: any;
            try {
                body = request.kind === 'ralph'
                    ? await remoteRalphLaunch(target.effectiveUrl, request.body as Record<string, unknown>)
                    : await requestJson(`${target.effectiveUrl}${path}`, startTimeoutMs, { method: 'POST', body: { task: request.body } });
            } catch (err) {
                // A timeout, lost response or server-side error may follow durable
                // admission. Only a definitive client rejection proves non-admission.
                // Do not expose fetch errors (which may contain private endpoints).
                const rejected = err instanceof RemoteRejectedError && err.status >= 400 && err.status < 500 && err.status !== 408;
                throw new RemoteChatAdmissionError(rejected
                    ? `Remote server "${label}" rejected the request (HTTP ${err.status}). The chat was not started.`
                    : `Remote server "${label}" did not confirm admission. Admission is uncertain; inspect the remote chat list before retrying. Do not launch a duplicate job.`,
                rejected ? 'rejected' : 'uncertain');
            }
            // A transport change during admission must not publish a guessed owner.
            try {
                assertCurrentTarget(server.id, target);
                const after = await requestJson(`${target.effectiveUrl}/api/health`, listTimeoutMs);
                assertCurrentTarget(server.id, target);
                if (after?.serverIdentity !== serverIdentity) throw new Error('Server identity changed');
            } catch {
                throw new RemoteChatAdmissionError('Remote job admission is uncertain: owning server unavailable or replaced. Do not launch a duplicate job.', 'uncertain');
            }
            if (request.kind === 'ralph') {
                if (!isRemoteId(body?.processId) || (body.sessionId !== undefined && !isRemoteId(body.sessionId))) {
                    throw new RemoteChatAdmissionError(`Remote server "${label}" returned invalid Ralph admission identities. Admission is uncertain; inspect the remote chat list. Do not launch a duplicate job.`, 'uncertain');
                }
                if (grilling && (body.phase !== 'grilling' || typeof body.sessionId !== 'string')) {
                    throw new RemoteChatAdmissionError(`Remote server "${label}" did not confirm native grilling admission. Admission is uncertain; inspect the remote chat list. Do not launch a duplicate job.`, 'uncertain');
                }
                return { serverIdentity, processId: body.processId, ...(typeof body.sessionId === 'string' ? { sessionId: body.sessionId } : {}),
                    ...(resultDelivery ? { resultDelivery } : {}) };
            }
            const chatId: unknown = body?.chat?.id;
            const taskId = body?.chat?.queue?.id ?? (typeof chatId === 'string' && chatId.startsWith('queue_') ? chatId.slice('queue_'.length) : undefined);
            if (!isRemoteId(taskId) || !isRemoteId(toQueueProcessId(taskId))) {
                throw new RemoteChatAdmissionError(`Remote server "${label}" returned an invalid task identity. Admission is uncertain; inspect the remote chat list. Do not launch a duplicate job.`, 'uncertain');
            }
            return { serverIdentity, processId: toQueueProcessId(taskId), ...(resultDelivery ? { resultDelivery } : {}) };
        },

        async postRemoteChat(request) {
            const server = options.remoteServers?.list().find(s => s.id === request.serverId);
            if (!server?.effectiveUrl) {
                throw new RemoteChatAdmissionError('Remote server is unregistered or offline. No follow-up was sent.', 'not-started');
            }
            if (![request.workspaceId, request.processId].every(isRemoteId)) {
                throw new RemoteChatAdmissionError('An exact remote workspace and process identity are required. No follow-up was sent.', 'not-started');
            }
            const target = { effectiveUrl: server.effectiveUrl, serverIdentity: server.serverIdentity };
            const query = new URLSearchParams({ workspace: request.workspaceId });
            const processPath = `/api/processes/${encodeURIComponent(request.processId)}`;
            let serverIdentity: string;
            let model = request.model;
            let reasoningEffort: string | undefined;
            try {
                const health = await requestJson(`${target.effectiveUrl}/api/health`, listTimeoutMs);
                assertCurrentTarget(server.id, target);
                if (!isRemoteId(health?.serverIdentity)
                    || (target.serverIdentity && health.serverIdentity !== target.serverIdentity)) {
                    throw new Error('Remote owner unavailable or replaced');
                }
                serverIdentity = health.serverIdentity;
                const detail = await rejectedAsRest(() => remoteChatReads(target.effectiveUrl, listTimeoutMs)
                    .get(request.processId, { workspace: request.workspaceId, exclude: ['conversation', 'toolCalls'] }));
                assertCurrentTarget(server.id, target);
                const proc: any = detail?.process;
                if (!proc || proc.id !== request.processId || proc.metadata?.workspaceId !== request.workspaceId
                    || proc.type !== 'chat' || proc.archived) {
                    throw new Error('Exact remote chat owner unavailable');
                }
                const provider = resolveRecordedProvider(proc);
                if ((model || request.effortTier) && !provider) throw new Error('Remote provider unavailable');
                if (!model && request.effortTier) {
                    // Read the owning server's configured mapping, never origin defaults.
                    const tier = await remoteEffortTier(target.effectiveUrl, provider!, request.effortTier);
                    assertCurrentTarget(server.id, target);
                    if (!isRemoteId(tier?.model)
                        || (tier.reasoningEffort !== undefined && !['low', 'medium', 'high', 'xhigh'].includes(tier.reasoningEffort))) {
                        throw new Error('Remote effort tier unavailable');
                    }
                    model = tier.model;
                    reasoningEffort = tier.reasoningEffort;
                }
                if (model && resolveModelForProvider(provider!, model).coerced) throw new Error('Incompatible remote model');
                const before = await requestJson(`${target.effectiveUrl}/api/health`, listTimeoutMs);
                assertCurrentTarget(server.id, target);
                if (before?.serverIdentity !== serverIdentity) throw new Error('Remote owner changed');
            } catch {
                throw new RemoteChatAdmissionError('Remote chat ownership or follow-up settings could not be verified. No follow-up was sent.', 'not-started');
            }
            let body: any;
            let resultDelivery: import('../delegation/remote-delegation-return').UnavailableRemoteResult | undefined;
            if (request.resultOrigin && options.remoteResults) {
                const tracked = await options.remoteResults.dispatch(request.serverId, {
                    version: 1, kind: 'follow-up', workspaceId: request.workspaceId, targetProcessId: request.processId,
                    body: { content: request.content, ...(request.mode ? { mode: request.mode } : {}),
                        ...(model ? { model } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) },
                }, request.resultOrigin, serverIdentity);
                if (tracked && !('unavailable' in tracked)) return tracked;
                resultDelivery = tracked?.unavailable;
            }
            try {
                body = await requestJson(`${target.effectiveUrl}${processPath}/message?${query}`, startTimeoutMs, {
                    method: 'POST', body: {
                        content: request.content,
                        ...(request.mode ? { mode: request.mode } : {}),
                        ...(model ? { model } : {}),
                        ...(reasoningEffort ? { reasoningEffort } : {}),
                        ...(request.attachments?.length ? { attachments: request.attachments } : {}),
                        deliveryMode: request.deliveryMode === 'steer' ? 'immediate' : request.deliveryMode ?? 'enqueue',
                    },
                });
            } catch (err) {
                const rejected = err instanceof RemoteRejectedError && err.status >= 400 && err.status < 500 && err.status !== 408;
                throw new RemoteChatAdmissionError(rejected
                    ? `Remote server rejected the follow-up (HTTP ${err.status}). No follow-up was admitted.`
                    : 'Remote follow-up admission is uncertain. Inspect the remote chat before retrying. Do not send a duplicate follow-up.',
                rejected ? 'rejected' : 'uncertain');
            }
            try {
                assertCurrentTarget(server.id, target);
                const after = await requestJson(`${target.effectiveUrl}/api/health`, listTimeoutMs);
                assertCurrentTarget(server.id, target);
                if (after?.serverIdentity !== serverIdentity || body?.processId !== request.processId
                    || !Number.isSafeInteger(body?.turnIndex) || body.turnIndex < -1) {
                    throw new Error('Invalid follow-up acknowledgment');
                }
            } catch {
                throw new RemoteChatAdmissionError('Remote follow-up admission is uncertain: owner or acknowledgment unavailable. Do not send a duplicate follow-up.', 'uncertain');
            }
            return { serverIdentity, processId: request.processId, turnIndex: body.turnIndex,
                ...(body.delivery === 'steered' || body.delivery === 'queued' ? { delivery: body.delivery } : {}),
                ...(resultDelivery ? { resultDelivery } : {}) };
        },
    };
}
