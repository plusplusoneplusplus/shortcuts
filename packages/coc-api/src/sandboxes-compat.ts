/**
 * SandboxService messages <-> the JSON shapes servers and the dashboard used
 * over the old `/api/sandboxes` and `/api/repo-groups/:id/remote-chats` routes
 * (`SandboxInfo`, `SandboxOverviewRow`, `RemoteProjectChat`, ... in
 * coc-client's contracts). The server answers RPCs from its JSON records with
 * the `...Message` builders; callers turn answers back with the `...Json`
 * readers, so code written against the JSON shapes keeps working. Browser-safe.
 */
import { create } from '@bufbuild/protobuf';
import { timestampDate, timestampFromDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import {
    SandboxApplyMode, SandboxApplyOutcome, SandboxApplyResultSchema, SandboxCachedRepoSchema, SandboxCapacityState,
    SandboxChatSchema, SandboxCloseCheckSchema, SandboxFirstChatSchema, SandboxFirstChatState, SandboxFirstChatStatusSchema,
    SandboxHostSignInSchema, SandboxOriginSchema, SandboxPullRequestOutcome, SandboxPullRequestResultSchema, SandboxPullRequestSchema,
    SandboxPullRequestState, SandboxArtifactSchema, SandboxRepoCloseStateSchema, SandboxRepoSchema, SandboxRepoSpecSchema, SandboxRepoUsageSchema,
    SandboxSchema, SandboxSetupFailureSchema, SandboxSetupSchema, SandboxState, SandboxThreadReportSchema, SandboxThreadReportState,
    SandboxThreadSchema, SandboxThreadState,
    type CreateSandboxRequest, type GetSandboxCapacityResponse, type Sandbox, type SandboxApplyResult, type SandboxChat,
    type SandboxArtifact, type SandboxCloseCheck, type SandboxPullRequest, type SandboxPullRequestResult, type SandboxRepoSpec, type SandboxThread,
} from './gen/coc/v1/sandbox_pb';
import { LOCAL_RUN_SERVER_ID, sandboxRunLocation } from './run-location';

// ── JSON shapes (structurally the coc-client contracts) ──────────────────────

type SandboxStatusJson = 'preparing' | 'ready' | 'failed' | 'parked' | 'removed';
type PullRequestStateJson = 'open' | 'draft' | 'merged' | 'closed';

export interface SandboxRepoRequestJson { url: string; baseRef?: string; readOnly?: boolean; setupCommand?: string }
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
export interface SandboxFirstChatRequestJson {
    content: string; mode?: 'ask' | 'autopilot'; provider?: string; model?: string; reasoningEffort?: string; effortTier?: string; attachments?: unknown[];
}
export interface SandboxInfoJson {
    id: string; title: string; status: SandboxStatusJson; workspaceId: string; rootPath: string; branch: string;
    repos: SandboxRepoJson[]; available?: SandboxAvailableRepoJson[]; origin?: SandboxOriginJson;
    createdAt: string; updatedAt: string; error?: string; parkedAt?: string; requestId?: string; sizeBytes?: number;
    chats?: SandboxChatJson[]; firstChat?: { state: 'pending' | 'started' | 'failed'; processId?: string; error?: string };
    local?: boolean; environmentId?: string;
}
export interface CreateSandboxRequestJson {
    repos: SandboxRepoRequestJson[]; available?: SandboxRepoRequestJson[]; title?: string; origin?: SandboxOriginJson;
    requestId?: string; firstChat?: SandboxFirstChatRequestJson; environmentId?: string;
}
export interface SandboxOverviewRowJson {
    id: string; title: string; status: SandboxStatusJson; branch: string; repos: string[]; availableRepos?: string[];
    usedBy: { local: boolean; server?: string; serverLabel?: string; projectId?: string; projectName?: string };
    chats: SandboxChatJson[]; pullRequests?: Array<{ name: string; url: string }>; sizeBytes?: number;
    createdAt: string; activityAt: string; parkedAt?: string; error?: string;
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

/** `squash` | `merge` | undefined from the RPC apply mode. */
export function applyModeJson(mode: SandboxApplyMode): 'squash' | 'merge' | undefined {
    return mode === SandboxApplyMode.MERGE ? 'merge' : mode === SandboxApplyMode.SQUASH ? 'squash' : undefined;
}

export function applyModeMessage(mode?: 'squash' | 'merge'): SandboxApplyMode {
    return mode === 'merge' ? SandboxApplyMode.MERGE : mode === 'squash' ? SandboxApplyMode.SQUASH : SandboxApplyMode.UNSPECIFIED;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const time = (iso?: string): Timestamp | undefined => {
    const ms = iso ? Date.parse(iso) : NaN;
    return Number.isFinite(ms) ? timestampFromDate(new Date(ms)) : undefined;
};
const iso = (t?: Timestamp): string | undefined => (t ? timestampDate(t).toISOString() : undefined);
const opt = <K extends string, V>(key: K, value: V | undefined | ''): { [P in K]?: V } =>
    (value === undefined || value === '' ? {} : { [key]: value }) as { [P in K]?: V };
const bytes = (n?: number) => BigInt(Math.max(0, Math.round(n ?? 0)));

// ── JSON -> message (server side) ────────────────────────────────────────────

export function sandboxChatMessage(c: SandboxChatJson): SandboxChat {
    return create(SandboxChatSchema, {
        chatId: c.processId, title: c.title ?? '', status: c.status, waitingOnYou: (c.pendingAskUserCount ?? 0) > 0,
        parentChatId: c.parentProcessId ?? '', activityAt: time(c.activityAt), promptPreview: c.promptPreview ?? '',
        endTime: time(c.endTime), pendingQuestions: c.pendingAskUserCount ?? 0, openDecisions: c.openDecisionCount ?? 0, lastReplyPreview: c.lastReplyPreview ?? '',
        liveStatus: c.liveStatus ?? '', resolvedAt: time(c.resolvedAt), restartResumeAt: time(c.restartResumeAt),
        artifacts: (c.artifacts ?? []).map(artifactMessage),
    });
}

const artifactMessage = (a: SandboxArtifactJson): SandboxArtifact => create(SandboxArtifactSchema, { id: a.id, title: a.title, kind: a.kind });
const artifactsJson = (list: readonly SandboxArtifact[]): { artifacts?: SandboxArtifactJson[] } =>
    (list.length ? { artifacts: list.map(a => ({ id: a.id, title: a.title, kind: a.kind })) } : {});

function pullRequestMessage(repo: string, pr: SandboxPullRequestJson): SandboxPullRequest {
    return create(SandboxPullRequestSchema, {
        repo, url: pr.url, number: BigInt(pr.id ?? 0), state: pr.state ? PR_STATE[pr.state] : SandboxPullRequestState.UNSPECIFIED, stateAt: time(pr.stateAt),
    });
}

function repoSpecMessage(r: SandboxRepoRequestJson & { name?: string }): SandboxRepoSpec {
    return create(SandboxRepoSpecSchema, {
        url: r.url, baseRef: r.baseRef ?? '', readOnly: r.readOnly === true, setupCommand: r.setupCommand ?? '', name: r.name ?? '',
    });
}

/** A full sandbox record (`SandboxInfo`). */
export function sandboxMessage(s: SandboxInfoJson): Sandbox {
    const prs = s.repos.flatMap(r => (r.pullRequest ? [pullRequestMessage(r.name, r.pullRequest)] : []));
    return create(SandboxSchema, {
        id: s.id, title: s.title, state: s.status === 'removed' ? SandboxState.UNSPECIFIED : STATE[s.status], branch: s.branch,
        repos: s.repos.map(r => r.name), availableRepos: (s.available ?? []).map(r => r.name),
        local: s.local === true, serverId: s.origin?.server ?? '', projectId: s.origin?.project ?? '',
        chats: (s.chats ?? []).map(sandboxChatMessage), pullRequests: prs, sizeBytes: bytes(s.sizeBytes),
        createdAt: time(s.createdAt), activityAt: time(s.updatedAt), parkedAt: time(s.parkedAt), error: s.error ?? '',
        workspaceId: s.workspaceId, rootPath: s.rootPath,
        repoDetails: s.repos.map(r => create(SandboxRepoSchema, {
            url: r.url, name: r.name, path: r.path, readOnly: r.readOnly, baseRef: r.baseRef ?? '', baseSha: r.baseSha ?? '',
            copied: r.copied ?? [],
            setup: r.setup ? create(SandboxSetupSchema, { command: r.setup.command, ok: r.setup.ok, output: r.setup.output ?? '' }) : undefined,
            pullRequest: r.pullRequest ? pullRequestMessage(r.name, r.pullRequest) : undefined,
        })),
        availableRepoDetails: (s.available ?? []).map(repoSpecMessage),
        origin: s.origin ? create(SandboxOriginSchema, {
            server: s.origin.server, project: s.origin.project ?? '', instructions: s.origin.instructions ?? '',
        }) : undefined,
        updatedAt: time(s.updatedAt), requestId: s.requestId ?? '',
        firstChat: s.firstChat ? create(SandboxFirstChatStatusSchema, {
            state: FIRST_CHAT[s.firstChat.state], chatId: s.firstChat.processId ?? '', error: s.firstChat.error ?? '',
        }) : undefined,
        environmentId: s.environmentId ?? '',
    });
}

/** An Admin overview row: who uses the sandbox, without the checkout details. */
export function sandboxOverviewMessage(row: SandboxOverviewRowJson): Sandbox {
    return create(SandboxSchema, {
        id: row.id, title: row.title, state: row.status === 'removed' ? SandboxState.UNSPECIFIED : STATE[row.status], branch: row.branch,
        repos: row.repos, availableRepos: row.availableRepos ?? [],
        local: row.usedBy.local, serverId: row.usedBy.server ?? '', serverLabel: row.usedBy.serverLabel ?? '',
        projectId: row.usedBy.projectId ?? '', projectName: row.usedBy.projectName ?? '',
        chats: row.chats.map(sandboxChatMessage),
        pullRequests: (row.pullRequests ?? []).map(p => create(SandboxPullRequestSchema, { repo: p.name, url: p.url })),
        sizeBytes: bytes(row.sizeBytes), createdAt: time(row.createdAt), activityAt: time(row.activityAt),
        parkedAt: time(row.parkedAt), error: row.error ?? '',
    });
}

export function capacityMessage(s: SandboxManagerStatusJson): GetSandboxCapacityResponse {
    return {
        $typeName: 'coc.v1.GetSandboxCapacityResponse',
        state: CAPACITY[s.state] ?? SandboxCapacityState.UNSPECIFIED,
        max: s.capacity.max, active: s.capacity.active, preparing: s.capacity.preparing, parked: s.capacity.parked,
        maxPerRepo: s.perRepo.default, location: s.disk.location,
        freeBytes: bytes(s.disk.freeBytes), minFreeBytes: bytes(s.disk.minFreeBytes),
        enabled: s.enabled,
        repoUsage: s.perRepo.usage.map(u => create(SandboxRepoUsageSchema, u)),
        cacheBytes: bytes(s.disk.cacheBytes),
        cachedRepos: s.cachedRepos.map(c => create(SandboxCachedRepoSchema, { repo: c.repo, lastFetchAt: time(c.lastFetchAt) })),
        signIns: s.auth.map(a => create(SandboxHostSignInSchema, { host: a.host, ok: a.ok, how: a.how ?? '' })),
    };
}

export function closeCheckMessage(c: SandboxCloseCheckJson): SandboxCloseCheck {
    return create(SandboxCloseCheckSchema, {
        running: c.running.map(r => create(SandboxChatSchema, { chatId: r.processId, title: r.title ?? '', status: r.status })),
        waiting: c.waiting.map(w => create(SandboxChatSchema, {
            chatId: w.processId, title: w.title ?? '', status: 'waiting', waitingOnYou: true, pendingQuestions: w.questions,
        })),
        repos: c.repos.map(r => create(SandboxRepoCloseStateSchema, r)),
    });
}

export function pullRequestResultMessage(r: SandboxPullRequestResultJson): SandboxPullRequestResult {
    return create(SandboxPullRequestResultSchema, {
        repo: r.name, outcome: OUTCOME[r.outcome] ?? SandboxPullRequestOutcome.UNSPECIFIED, url: r.url ?? '', error: r.error ?? '',
    });
}

export function applyResultMessage(r: SandboxApplyResultJson): SandboxApplyResult {
    return create(SandboxApplyResultSchema, {
        repo: r.name, outcome: APPLY[r.outcome] ?? SandboxApplyOutcome.UNSPECIFIED, folder: r.folder ?? '', commit: r.commit ?? '', error: r.error ?? '',
    });
}

/**
 * A project thread as a SandboxThread. `localMachine` names this server for
 * a thread whose sandbox it hosts itself (its short host name).
 */
export function sandboxThreadMessage(t: RemoteProjectChatJson, localMachine = ''): SandboxThread {
    const local = !t.serverId || t.serverId === LOCAL_RUN_SERVER_ID;
    return create(SandboxThreadSchema, {
        id: t.id, projectId: t.projectId, serverId: t.serverId, serverLabel: t.serverLabel ?? '', sandboxId: t.sandboxId,
        workspaceId: t.workspaceId, title: t.title, state: THREAD[t.state] ?? SandboxThreadState.UNSPECIFIED, chatId: t.processId ?? '',
        error: t.error ?? '', createdAt: time(t.createdAt), updatedAt: time(t.updatedAt), online: t.online === true,
        baseUrl: t.baseUrl ?? '', branch: t.branch ?? '',
        pullRequests: (t.pullRequests ?? []).map(p => create(SandboxPullRequestSchema, {
            repo: p.name, url: p.url, state: p.state ? PR_STATE[p.state] : SandboxPullRequestState.UNSPECIFIED,
        })),
        setupFailures: (t.setupFailures ?? []).map(f => create(SandboxSetupFailureSchema, { repo: f.name, output: f.output ?? '' })),
        availableRepos: t.availableRepos ?? [],
        sandboxState: t.sandboxStatus === 'removed' ? SandboxState.REMOVED : t.sandboxStatus ? STATE[t.sandboxStatus] : SandboxState.UNSPECIFIED,
        chatStatus: t.chatStatus ?? '', activityAt: time(t.activityAt), pendingQuestions: t.pendingAskUserCount ?? 0, openDecisions: t.openDecisionCount ?? 0,
        lastReplyPreview: t.lastReplyPreview ?? '', liveStatus: t.liveStatus ?? '', resolvedAt: time(t.resolvedAt),
        sandboxChats: (t.sandboxChats ?? []).map(sandboxChatMessage), parentChatId: t.parentProcessId ?? '',
        artifacts: (t.artifacts ?? []).map(artifactMessage),
        report: t.report ? create(SandboxThreadReportSchema, {
            state: REPORT[t.report.state], reportedAt: time(t.report.reportedAt), reason: t.report.reason ?? '',
        }) : undefined,
        runLocation: sandboxRunLocation({
            serverId: t.serverId, machine: local ? localMachine : t.serverLabel || t.serverId,
            sandboxId: t.sandboxId, branch: t.branch, sandboxStatus: t.sandboxStatus, online: t.online,
        }),
    });
}

export function createSandboxRequestMessage(body: CreateSandboxRequestJson): Omit<CreateSandboxRequest, '$typeName'> {
    return {
        repos: (body.repos ?? []).map(repoSpecMessage),
        available: (body.available ?? []).map(repoSpecMessage),
        title: body.title ?? '',
        origin: body.origin ? create(SandboxOriginSchema, {
            server: body.origin.server, project: body.origin.project ?? '', instructions: body.origin.instructions ?? '',
        }) : undefined,
        requestId: body.requestId ?? '',
        firstChat: body.firstChat ? create(SandboxFirstChatSchema, {
            content: body.firstChat.content, mode: body.firstChat.mode ?? '', provider: body.firstChat.provider ?? '',
            model: body.firstChat.model ?? '', reasoningEffort: body.firstChat.reasoningEffort ?? '', effortTier: body.firstChat.effortTier ?? '',
            attachmentsJson: body.firstChat.attachments?.length ? JSON.stringify(body.firstChat.attachments) : '',
        }) : undefined,
        environmentId: body.environmentId ?? '',
    };
}

// ── message -> JSON (callers) ────────────────────────────────────────────────

const repoSpecJson = (r: SandboxRepoSpec): SandboxRepoRequestJson => ({
    url: r.url, ...opt('baseRef', r.baseRef), ...(r.readOnly ? { readOnly: true } : {}), ...opt('setupCommand', r.setupCommand),
});

export function createSandboxRequestJson(req: CreateSandboxRequest): CreateSandboxRequestJson {
    let attachments: unknown[] | undefined;
    if (req.firstChat?.attachmentsJson) {
        try { attachments = JSON.parse(req.firstChat.attachmentsJson) as unknown[]; } catch { attachments = undefined; }
    }
    const fc = req.firstChat;
    return {
        repos: req.repos.map(repoSpecJson),
        ...(req.available.length ? { available: req.available.map(repoSpecJson) } : {}),
        ...opt('title', req.title),
        ...(req.origin ? { origin: {
            server: req.origin.server, ...opt('project', req.origin.project), ...opt('instructions', req.origin.instructions),
        } } : {}),
        ...opt('requestId', req.requestId),
        ...(fc ? { firstChat: {
            content: fc.content, ...opt('mode', fc.mode as 'ask' | 'autopilot' | ''), ...opt('provider', fc.provider), ...opt('model', fc.model),
            ...opt('reasoningEffort', fc.reasoningEffort), ...opt('effortTier', fc.effortTier), ...(attachments ? { attachments } : {}),
        } } : {}),
        ...opt('environmentId', req.environmentId),
    };
}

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
