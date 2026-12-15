/**
 * SandboxService messages -> the JSON shapes the dashboard used over the old
 * `/api/sandboxes` and `/api/repo-groups/:id/remote-chats` routes
 * (`SandboxInfo`, `RemoteProjectChat`, ...). The server's own converters live
 * in packages/coc/src/server/sandboxes/sandbox-messages.ts. Browser-safe.
 */
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import {
    SandboxApplyMode, SandboxApplyOutcome, SandboxCapacityState, SandboxFirstChatState, SandboxPullRequestOutcome,
    SandboxPullRequestState, SandboxState, SandboxThreadReportState, SandboxThreadState,
    type GetSandboxCapacityResponse, type Sandbox, type SandboxApplyResult, type SandboxChat,
    type SandboxArtifact, type SandboxCloseCheck, type SandboxPullRequest, type SandboxPullRequestResult, type SandboxThread,
} from './gen/coc/v1/sandbox_pb';

// ── JSON shapes (structurally the coc-client contracts) ──────────────────────

type SandboxStatusJson = 'preparing' | 'ready' | 'failed' | 'parked' | 'removed';
type PullRequestStateJson = 'open' | 'draft' | 'merged' | 'closed';

export interface SandboxAvailableRepoJson { url: string; name: string; readOnly: boolean; baseRef?: string; setupCommand?: string }
export interface SandboxPullRequestJson { url: string; id: number; state?: PullRequestStateJson; stateAt?: string }
export interface SandboxRepoJson {
    url: string; name: string; path: string; readOnly: boolean; baseRef?: string; baseSha?: string;
    pullRequest?: SandboxPullRequestJson; copied?: string[]; setup?: { command: string; ok: boolean; output?: string };
}
export interface SandboxOriginJson { server: string; project?: string; instructions?: string }
export interface SandboxChatJson {
    processId: string; title?: string; status: string; promptPreview?: string; parentProcessId?: string; activityAt?: string;
    endTime?: string; pendingAskUserCount?: number; openDecisionCount?: number; lastReplyPreview?: string; liveStatus?: string; resolvedAt?: string; restartResumeAt?: string;
    artifacts?: SandboxArtifactJson[];
}
export interface SandboxArtifactJson { id: string; title: string; kind: string }
export interface SandboxInfoJson {
    id: string; title: string; status: SandboxStatusJson; workspaceId: string; rootPath: string; branch: string;
    repos: SandboxRepoJson[]; available?: SandboxAvailableRepoJson[]; origin?: SandboxOriginJson;
    createdAt: string; updatedAt: string; error?: string; parkedAt?: string; requestId?: string; sizeBytes?: number;
    chats?: SandboxChatJson[]; firstChat?: { state: 'pending' | 'started' | 'failed'; processId?: string; error?: string };
    local?: boolean; environmentId?: string;
}
export interface SandboxManagerStatusJson {
    version: 1;
    state: 'ok' | 'full' | 'low-disk' | 'hosting-off';
    enabled: boolean;
    capacity: { max: number; active: number; preparing: number; parked: number };
    perRepo: { default: number; usage: Array<{ repo: string; active: number; limit: number }> };
    disk: { location: string; freeBytes?: number; minFreeBytes: number; cacheBytes: number };
    cachedRepos: Array<{ repo: string; lastFetchAt?: string }>;
    auth: Array<{ host: string; ok: boolean; how?: 'account' | 'gh' | 'az' | 'git' }>;
}
export interface SandboxCloseCheckJson {
    running: Array<{ processId: string; title?: string; status: string }>;
    waiting: Array<{ processId: string; title?: string; questions: number }>;
    repos: Array<{ name: string; uncommitted: boolean; unpushedCommits: number }>;
}
export interface SandboxPullRequestResultJson { name: string; outcome: 'created' | 'existing' | 'no-changes' | 'uncommitted' | 'failed'; url?: string; error?: string }
export interface SandboxApplyResultJson {
    name: string; outcome: 'applied' | 'no-changes' | 'uncommitted' | 'no-folder' | 'folder-dirty' | 'conflict' | 'failed';
    folder?: string; commit?: string; error?: string;
}
export interface RemoteProjectChatJson {
    id: string; projectId: string; serverId: string; serverLabel?: string; sandboxId: string; workspaceId: string; title: string;
    state: 'preparing' | 'started' | 'failed' | 'uncertain'; processId?: string; error?: string; createdAt: string; updatedAt: string;
    online?: boolean; baseUrl?: string; branch?: string;
    pullRequests?: Array<{ name: string; url: string; state?: PullRequestStateJson }>;
    setupFailures?: Array<{ name: string; output?: string }>; availableRepos?: string[]; sandboxStatus?: SandboxStatusJson;
    chatStatus?: string; activityAt?: string; pendingAskUserCount?: number; openDecisionCount?: number; lastReplyPreview?: string; liveStatus?: string;
    resolvedAt?: string; sandboxChats?: SandboxChatJson[]; parentProcessId?: string; artifacts?: SandboxArtifactJson[];
    report?: { state: 'watching' | 'reported' | 'failed' | 'stopped'; reportedAt?: string; reason?: string };
}

// ── Enum tables ──────────────────────────────────────────────────────────────

const flip = <K extends string, V extends number>(table: Record<K, V>) =>
    Object.fromEntries(Object.entries(table).map(([k, v]) => [v, k])) as Record<V, K>;

const STATE = { preparing: SandboxState.PREPARING, ready: SandboxState.READY, failed: SandboxState.FAILED, parked: SandboxState.PARKED } as const;
const STATE_JSON = flip(STATE);
const PR_STATE = {
    open: SandboxPullRequestState.OPEN, draft: SandboxPullRequestState.DRAFT, merged: SandboxPullRequestState.MERGED, closed: SandboxPullRequestState.CLOSED,
} as const;
const PR_STATE_JSON = flip(PR_STATE);
const CAPACITY = {
    'ok': SandboxCapacityState.OK, 'full': SandboxCapacityState.FULL, 'low-disk': SandboxCapacityState.LOW_DISK, 'hosting-off': SandboxCapacityState.OFF,
} as const;
const CAPACITY_JSON = flip(CAPACITY);
const OUTCOME = {
    'created': SandboxPullRequestOutcome.CREATED, 'existing': SandboxPullRequestOutcome.EXISTING, 'no-changes': SandboxPullRequestOutcome.NO_CHANGES,
    'uncommitted': SandboxPullRequestOutcome.UNCOMMITTED, 'failed': SandboxPullRequestOutcome.FAILED,
} as const;
const OUTCOME_JSON = flip(OUTCOME);
const APPLY = {
    'applied': SandboxApplyOutcome.APPLIED, 'no-changes': SandboxApplyOutcome.NO_CHANGES, 'uncommitted': SandboxApplyOutcome.UNCOMMITTED,
    'no-folder': SandboxApplyOutcome.NO_FOLDER, 'folder-dirty': SandboxApplyOutcome.FOLDER_DIRTY, 'conflict': SandboxApplyOutcome.CONFLICT,
    'failed': SandboxApplyOutcome.FAILED,
} as const;
const APPLY_JSON = flip(APPLY);
const FIRST_CHAT = { pending: SandboxFirstChatState.PENDING, started: SandboxFirstChatState.STARTED, failed: SandboxFirstChatState.FAILED } as const;
const FIRST_CHAT_JSON = flip(FIRST_CHAT);
const THREAD = {
    preparing: SandboxThreadState.PREPARING, started: SandboxThreadState.STARTED, failed: SandboxThreadState.FAILED, uncertain: SandboxThreadState.UNCERTAIN,
} as const;
const THREAD_JSON = flip(THREAD);
const REPORT = {
    watching: SandboxThreadReportState.WATCHING, reported: SandboxThreadReportState.REPORTED,
    failed: SandboxThreadReportState.FAILED, stopped: SandboxThreadReportState.STOPPED,
} as const;
const REPORT_JSON = flip(REPORT);

export function applyModeMessage(mode?: 'squash' | 'merge'): SandboxApplyMode {
    return mode === 'merge' ? SandboxApplyMode.MERGE : mode === 'squash' ? SandboxApplyMode.SQUASH : SandboxApplyMode.UNSPECIFIED;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const iso = (t?: Timestamp): string | undefined => (t ? timestampDate(t).toISOString() : undefined);
const opt = <K extends string, V>(key: K, value: V | undefined | ''): { [P in K]?: V } =>
    (value === undefined || value === '' ? {} : { [key]: value }) as { [P in K]?: V };

// ── message -> JSON (callers) ────────────────────────────────────────────────

const artifactsJson = (list: readonly SandboxArtifact[]): { artifacts?: SandboxArtifactJson[] } =>
    (list.length ? { artifacts: list.map(a => ({ id: a.id, title: a.title, kind: a.kind })) } : {});


export function sandboxChatJson(c: SandboxChat): SandboxChatJson {
    return {
        processId: c.chatId, ...opt('title', c.title), status: c.status, ...opt('promptPreview', c.promptPreview),
        ...opt('parentProcessId', c.parentChatId), ...opt('activityAt', iso(c.activityAt)), ...opt('endTime', iso(c.endTime)),
        ...(c.pendingQuestions ? { pendingAskUserCount: c.pendingQuestions } : {}),
        ...(c.openDecisions ? { openDecisionCount: c.openDecisions } : {}),
        ...opt('lastReplyPreview', c.lastReplyPreview), ...opt('liveStatus', c.liveStatus),
        ...opt('resolvedAt', iso(c.resolvedAt)), ...opt('restartResumeAt', iso(c.restartResumeAt)),
        ...artifactsJson(c.artifacts),
    };
}

const pullRequestJson = (p: SandboxPullRequest): SandboxPullRequestJson => ({
    url: p.url, id: Number(p.number), ...(p.state ? { state: PR_STATE_JSON[p.state] } : {}), ...opt('stateAt', iso(p.stateAt)),
});

/** A full sandbox (`SandboxInfo`) from CreateSandbox, GetSandbox or ListSandboxes with an origin. */
export function sandboxJson(s: Sandbox): SandboxInfoJson {
    return {
        id: s.id, title: s.title, status: STATE_JSON[s.state as keyof typeof STATE_JSON] ?? 'removed', workspaceId: s.workspaceId,
        rootPath: s.rootPath, branch: s.branch,
        repos: s.repoDetails.map(r => ({
            url: r.url, name: r.name, path: r.path, readOnly: r.readOnly, ...opt('baseRef', r.baseRef), ...opt('baseSha', r.baseSha),
            ...(r.pullRequest ? { pullRequest: pullRequestJson(r.pullRequest) } : {}),
            ...(r.copied.length ? { copied: r.copied } : {}),
            ...(r.setup ? { setup: { command: r.setup.command, ok: r.setup.ok, ...opt('output', r.setup.output) } } : {}),
        })),
        ...(s.availableRepoDetails.length ? { available: s.availableRepoDetails.map(r => ({
            url: r.url, name: r.name, readOnly: r.readOnly, ...opt('baseRef', r.baseRef), ...opt('setupCommand', r.setupCommand),
        })) } : {}),
        ...(s.origin ? { origin: {
            server: s.origin.server, ...opt('project', s.origin.project), ...opt('instructions', s.origin.instructions),
        } } : {}),
        createdAt: iso(s.createdAt) ?? '', updatedAt: iso(s.updatedAt) ?? iso(s.activityAt) ?? '',
        ...opt('error', s.error), ...opt('parkedAt', iso(s.parkedAt)), ...opt('requestId', s.requestId),
        ...(s.sizeBytes ? { sizeBytes: Number(s.sizeBytes) } : {}),
        chats: s.chats.map(sandboxChatJson),
        ...(s.firstChat ? { firstChat: {
            state: FIRST_CHAT_JSON[s.firstChat.state as keyof typeof FIRST_CHAT_JSON] ?? 'pending',
            ...opt('processId', s.firstChat.chatId), ...opt('error', s.firstChat.error),
        } } : {}),
        ...(s.local ? { local: true } : {}),
        ...opt('environmentId', s.environmentId),
    };
}

export function capacityJson(c: GetSandboxCapacityResponse): SandboxManagerStatusJson {
    return {
        version: 1,
        state: CAPACITY_JSON[c.state as keyof typeof CAPACITY_JSON] ?? 'ok',
        enabled: c.enabled,
        capacity: { max: c.max, active: c.active, preparing: c.preparing, parked: c.parked },
        perRepo: { default: c.maxPerRepo, usage: c.repoUsage.map(u => ({ repo: u.repo, active: u.active, limit: u.limit })) },
        disk: {
            location: c.location, ...(c.freeBytes ? { freeBytes: Number(c.freeBytes) } : {}),
            minFreeBytes: Number(c.minFreeBytes), cacheBytes: Number(c.cacheBytes),
        },
        cachedRepos: c.cachedRepos.map(r => ({ repo: r.repo, ...opt('lastFetchAt', iso(r.lastFetchAt)) })),
        auth: c.signIns.map(a => ({ host: a.host, ok: a.ok, ...(a.how ? { how: a.how as 'account' | 'gh' | 'az' | 'git' } : {}) })),
    };
}

export function closeCheckJson(c: SandboxCloseCheck): SandboxCloseCheckJson {
    return {
        running: c.running.map(r => ({ processId: r.chatId, ...opt('title', r.title), status: r.status })),
        waiting: c.waiting.map(w => ({ processId: w.chatId, ...opt('title', w.title), questions: w.pendingQuestions })),
        repos: c.repos.map(r => ({ name: r.name, uncommitted: r.uncommitted, unpushedCommits: r.unpushedCommits })),
    };
}

export function pullRequestResultJson(r: SandboxPullRequestResult): SandboxPullRequestResultJson {
    return { name: r.repo, outcome: OUTCOME_JSON[r.outcome as keyof typeof OUTCOME_JSON] ?? 'failed', ...opt('url', r.url), ...opt('error', r.error) };
}

export function applyResultJson(r: SandboxApplyResult): SandboxApplyResultJson {
    return {
        name: r.repo, outcome: APPLY_JSON[r.outcome as keyof typeof APPLY_JSON] ?? 'failed',
        ...opt('folder', r.folder), ...opt('commit', r.commit), ...opt('error', r.error),
    };
}

export function sandboxThreadJson(t: SandboxThread): RemoteProjectChatJson {
    return {
        id: t.id, projectId: t.projectId, serverId: t.serverId, ...opt('serverLabel', t.serverLabel), sandboxId: t.sandboxId,
        workspaceId: t.workspaceId, title: t.title, state: THREAD_JSON[t.state as keyof typeof THREAD_JSON] ?? 'uncertain',
        ...opt('processId', t.chatId), ...opt('error', t.error), createdAt: iso(t.createdAt) ?? '', updatedAt: iso(t.updatedAt) ?? '',
        // Always set: false tells the dashboard the host is offline (not just unknown).
        online: t.online, ...opt('baseUrl', t.baseUrl), ...opt('branch', t.branch),
        ...(t.pullRequests.length ? { pullRequests: t.pullRequests.map(p => ({
            name: p.repo, url: p.url, ...(p.state ? { state: PR_STATE_JSON[p.state] } : {}),
        })) } : {}),
        ...(t.setupFailures.length ? { setupFailures: t.setupFailures.map(f => ({ name: f.repo, ...opt('output', f.output) })) } : {}),
        ...(t.availableRepos.length ? { availableRepos: t.availableRepos } : {}),
        ...(t.sandboxState === SandboxState.REMOVED ? { sandboxStatus: 'removed' as const }
            : t.sandboxState ? { sandboxStatus: STATE_JSON[t.sandboxState as keyof typeof STATE_JSON] } : {}),
        ...opt('chatStatus', t.chatStatus), ...opt('activityAt', iso(t.activityAt)),
        ...(t.pendingQuestions ? { pendingAskUserCount: t.pendingQuestions } : {}),
        ...(t.openDecisions ? { openDecisionCount: t.openDecisions } : {}),
        ...opt('lastReplyPreview', t.lastReplyPreview), ...opt('liveStatus', t.liveStatus), ...opt('resolvedAt', iso(t.resolvedAt)),
        ...(t.sandboxChats.length ? { sandboxChats: t.sandboxChats.map(sandboxChatJson) } : {}),
        ...opt('parentProcessId', t.parentChatId), ...artifactsJson(t.artifacts),
        ...(t.report ? { report: {
            state: REPORT_JSON[t.report.state as keyof typeof REPORT_JSON] ?? 'watching',
            ...opt('reportedAt', iso(t.report.reportedAt)), ...opt('reason', t.report.reason),
        } } : {}),
    };
}
