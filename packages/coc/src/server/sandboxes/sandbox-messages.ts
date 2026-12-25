/**
 * SandboxService messages <-> the sandbox records this server works in
 * (`SandboxInfo`, `SandboxOverviewRow`, `RemoteProjectChat`, ... from
 * coc-shared). The RPC handlers answer with the `...Message` builders; the
 * calls this server makes to a remote sandbox host read the answers back
 * with the `...Json` readers.
 */
import { SandboxAutoCompactSettingsSchema } from '@plusplusoneplusplus/coc-api';
import { create } from '@bufbuild/protobuf';
import { timestampDate, timestampFromDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import {
    LOCAL_RUN_SERVER_ID, sandboxRunLocation,
    SandboxApplyMode, SandboxApplyOutcome, SandboxApplyResultSchema, SandboxCachedRepoSchema, SandboxCapacityState,
    SandboxChatSchema, SandboxCloseCheckSchema, SandboxFirstChatSchema, SandboxFirstChatState, SandboxFirstChatStatusSchema,
    SandboxDiskUsageSchema, SandboxHostLoadSchema, SandboxHostSignInSchema, SandboxOriginSchema, SandboxProjectExtensionsSchema, SandboxPullRequestOutcome, SandboxPullRequestResultSchema, SandboxPullRequestSchema,
    SandboxPullRequestState, SandboxArtifactSchema, SandboxRepoCloseStateSchema, SandboxRepoSchema, SandboxRepoSpecSchema, SandboxRepoUsageSchema,
    SandboxSchema, SandboxSetupFailureSchema, SandboxSetupSchema, SandboxStartupSchema, SandboxStartupStepSchema, SandboxState, SandboxThreadReportSchema, SandboxThreadReportState,
    SandboxThreadSchema, SandboxThreadState,
    type CreateSandboxRequest as CreateSandboxRequestMessage, type GetSandboxCapacityResponse, type Sandbox, type SandboxApplyResult as SandboxApplyResultMessage,
    type SandboxChat as SandboxChatMessage, type SandboxArtifact as SandboxArtifactMessage, type SandboxCloseCheck as SandboxCloseCheckMessage,
    type SandboxPullRequest as SandboxPullRequestMessage, type SandboxPullRequestResult as SandboxPullRequestResultMessage,
    type SandboxRepoSpec, type SandboxStartup as SandboxStartupMessage, type SandboxThread,
} from '@plusplusoneplusplus/coc-api';
import type {
    CreateSandboxRequest, RemoteProjectChat, SandboxApplyResult, SandboxChat, SandboxCloseCheck, SandboxInfo, SandboxManagerStatus,
    SandboxOverviewRow, SandboxProjectExtensions, SandboxPullRequest, SandboxPullRequestResult, SandboxRepoRequest, SandboxStartup, SandboxStartupStepName,
} from '@plusplusoneplusplus/coc-shared/coc';
import { parsePullRequestUrl } from '@plusplusoneplusplus/coc-native';
import { parseSandboxPluginSnapshotJson } from './sandbox-plugins';
import { Code, ConnectError } from '@connectrpc/connect';

type SandboxArtifactJson = { id: string; title: string; kind: string; updatedAt?: string };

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
const APPLY = {
    'applied': SandboxApplyOutcome.APPLIED, 'no-changes': SandboxApplyOutcome.NO_CHANGES, 'uncommitted': SandboxApplyOutcome.UNCOMMITTED,
    'no-folder': SandboxApplyOutcome.NO_FOLDER, 'folder-dirty': SandboxApplyOutcome.FOLDER_DIRTY, 'conflict': SandboxApplyOutcome.CONFLICT,
    'failed': SandboxApplyOutcome.FAILED,
} as const;
const FIRST_CHAT = { pending: SandboxFirstChatState.PENDING, started: SandboxFirstChatState.STARTED, failed: SandboxFirstChatState.FAILED } as const;
const FIRST_CHAT_JSON = flip(FIRST_CHAT);
const THREAD = {
    preparing: SandboxThreadState.PREPARING, started: SandboxThreadState.STARTED, failed: SandboxThreadState.FAILED, uncertain: SandboxThreadState.UNCERTAIN,
} as const;
const THREAD_JSON = flip(THREAD);
const REPORT = {
    watching: SandboxThreadReportState.WATCHING, reported: SandboxThreadReportState.REPORTED,
    suppressed: SandboxThreadReportState.SUPPRESSED,
    failed: SandboxThreadReportState.FAILED, stopped: SandboxThreadReportState.STOPPED,
} as const;
const REPORT_JSON = flip(REPORT);

/** `squash` | `merge` | undefined from the RPC apply mode. */
export function applyModeJson(mode: SandboxApplyMode): 'squash' | 'merge' | undefined {
    return mode === SandboxApplyMode.MERGE ? 'merge' : mode === SandboxApplyMode.SQUASH ? 'squash' : undefined;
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

export function sandboxChatMessage(c: SandboxChat): SandboxChatMessage {
    return create(SandboxChatSchema, {
        chatId: c.processId, title: c.title ?? '', status: c.status, waitingOnYou: (c.pendingAskUserCount ?? 0) > 0,
        parentChatId: c.parentProcessId ?? '', activityAt: time(c.activityAt), promptPreview: c.promptPreview ?? '',
        endTime: time(c.endTime), pendingQuestions: c.pendingAskUserCount ?? 0, pendingQuestionBatch: c.pendingAskUserBatchId ?? '', openDecisions: c.openDecisionCount ?? 0, lastReplyPreview: c.lastReplyPreview ?? '',
        liveStatus: c.liveStatus ?? '', lastOutputAt: time(c.lastOutputAt), resolvedAt: time(c.resolvedAt), restartResumeAt: time(c.restartResumeAt), usageLimitRetryAt: time(c.usageLimitRetryAt),
        usageLimitProvider: c.usageLimitProvider ?? '', needsYouNote: c.needsYouNote ?? '',
        artifacts: (c.artifacts ?? []).map(artifactMessage),
        startedAt: time(c.startedAt),
    });
}

const artifactMessage = (a: SandboxArtifactJson): SandboxArtifactMessage => create(SandboxArtifactSchema, { id: a.id, title: a.title, kind: a.kind, updatedAt: time(a.updatedAt) });
const artifactsJson = (list: readonly SandboxArtifactMessage[]): { artifacts?: SandboxArtifactJson[] } =>
    (list.length ? { artifacts: list.map(a => ({ id: a.id, title: a.title, kind: a.kind, ...opt('updatedAt', iso(a.updatedAt)) })) } : {});

const STARTUP_STEPS: readonly SandboxStartupStepName[] = ['slot', 'clone', 'fetch', 'base', 'worktree', 'submodules', 'copy', 'setup', 'finish', 'warm'];

/** Preparation timings; undefined when the sandbox has none. */
export function startupMessage(s: SandboxStartup | undefined): SandboxStartupMessage | undefined {
    if (!s) return undefined;
    return create(SandboxStartupSchema, {
        steps: s.steps.map(step => create(SandboxStartupStepSchema, {
            step: step.step, repo: step.repo ?? '', durationMs: BigInt(Math.max(0, Math.round(step.ms))), failed: step.failed === true,
        })),
        totalMs: BigInt(Math.max(0, Math.round(s.totalMs ?? 0))),
    });
}

/** Preparation timings from a host; steps this server doesn't know are dropped. */
export function startupJson(s: SandboxStartupMessage | undefined): { startup?: SandboxStartup } {
    if (!s) return {};
    const steps = s.steps
        .filter(step => (STARTUP_STEPS as readonly string[]).includes(step.step))
        .map(step => ({
            step: step.step as SandboxStartupStepName, ...opt('repo', step.repo), ms: Number(step.durationMs),
            ...(step.failed ? { failed: true } : {}),
        }));
    return { startup: { steps, ...(s.totalMs ? { totalMs: Number(s.totalMs) } : {}) } };
}

/** A pull request's number, read from its link (thread rows keep only the link). 0 when it isn't one. */
function numberFromUrl(url: string): bigint {
    return BigInt(parsePullRequestUrl(url)?.number ?? 0);
}

function pullRequestMessage(repo: string, pr: SandboxPullRequest): SandboxPullRequestMessage {
    return create(SandboxPullRequestSchema, {
        repo, url: pr.url, number: BigInt(pr.id ?? 0), state: pr.state ? PR_STATE[pr.state] : SandboxPullRequestState.UNSPECIFIED, stateAt: time(pr.stateAt),
    });
}

function repoSpecMessage(r: SandboxRepoRequest & { name?: string }): SandboxRepoSpec {
    return create(SandboxRepoSpecSchema, {
        url: r.url, baseRef: r.baseRef ?? '', readOnly: r.readOnly === true, setupCommand: r.setupCommand ?? '', name: r.name ?? '',
    });
}

/** A full sandbox record (`SandboxInfo`). */
export function sandboxMessage(s: SandboxInfo): Sandbox {
    return sandboxMessageWithOriginInstructions(s, true);
}

/** A sandbox list row; the origin's project instructions are not needed to list it. */
export function sandboxListMessage(s: SandboxInfo): Sandbox {
    return sandboxMessageWithOriginInstructions(s, false);
}

function sandboxMessageWithOriginInstructions(s: SandboxInfo, includeOriginInstructions: boolean): Sandbox {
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
            server: s.origin.server, project: s.origin.project ?? '', instructions: includeOriginInstructions ? s.origin.instructions ?? '' : '', label: s.origin.label ?? '',
        }) : undefined,
        updatedAt: time(s.updatedAt), requestId: s.requestId ?? '',
        firstChat: s.firstChat ? create(SandboxFirstChatStatusSchema, {
            state: FIRST_CHAT[s.firstChat.state], chatId: s.firstChat.processId ?? '', error: s.firstChat.error ?? '',
            queuedAt: time(s.firstChat.queuedAt),
        }) : undefined,
        environmentId: s.environmentId ?? '',
        startup: startupMessage(s.startup),
        unpushedCommits: s.unpushedCommits ?? 0,
    });
}

/** An Admin overview row: who uses the sandbox, without the checkout details. */
export function sandboxOverviewMessage(row: SandboxOverviewRow): Sandbox {
    return create(SandboxSchema, {
        id: row.id, title: row.title, state: row.status === 'removed' ? SandboxState.UNSPECIFIED : STATE[row.status], branch: row.branch,
        repos: row.repos, availableRepos: row.availableRepos ?? [],
        local: row.usedBy.local, serverId: row.usedBy.server ?? '', serverLabel: row.usedBy.serverLabel ?? '',
        projectId: row.usedBy.projectId ?? '', projectName: row.usedBy.projectName ?? '',
        chats: row.chats.map(sandboxChatMessage),
        pullRequests: (row.pullRequests ?? []).map(p => create(SandboxPullRequestSchema, { repo: p.name, url: p.url, number: numberFromUrl(p.url) })),
        sizeBytes: bytes(row.sizeBytes), ...(row.measuredSizeBytes !== undefined ? { measuredSizeBytes: BigInt(row.measuredSizeBytes) } : {}),
        measuredAt: time(row.measuredAt), createdAt: time(row.createdAt), activityAt: time(row.activityAt),
        parkedAt: time(row.parkedAt), error: row.error ?? '',
        startup: startupMessage(row.startup),
    });
}

export function capacityMessage(s: SandboxManagerStatus): GetSandboxCapacityResponse {
    return {
        $typeName: 'coc.v1.GetSandboxCapacityResponse',
        state: CAPACITY[s.state] ?? SandboxCapacityState.UNSPECIFIED,
        max: s.capacity.max, active: s.capacity.active, preparing: s.capacity.preparing, parked: s.capacity.parked,
        maxPerRepo: s.perRepo.default, location: s.disk.location,
        freeBytes: bytes(s.disk.freeBytes), freeBytesKnown: s.disk.freeBytes !== undefined, minFreeBytes: bytes(s.disk.minFreeBytes),
        enabled: s.enabled,
        repoUsage: s.perRepo.usage.map(u => create(SandboxRepoUsageSchema, u)),
        cacheBytes: bytes(s.disk.cacheBytes),
        cachedRepos: s.cachedRepos.map(c => create(SandboxCachedRepoSchema, { repo: c.repo, lastFetchAt: time(c.lastFetchAt) })),
        signIns: s.auth.map(a => create(SandboxHostSignInSchema, { host: a.host, ok: a.ok, how: a.how ?? '' })),
        diskWarningsEnabled: s.diskWarnings?.enabled ?? false,
        diskWarningHostName: s.diskWarnings?.hostName ?? '',
        diskWarningMinFreeBytes: BigInt(s.diskWarnings?.minFreeBytes ?? 0),
        diskWarningMaxSandboxBytes: BigInt(s.diskWarnings?.maxSandboxBytes ?? 0),
        diskWarningLowFree: s.diskWarnings?.lowFree ?? false,
        largestSandboxes: (s.diskWarnings?.largest ?? []).map(item => create(SandboxDiskUsageSchema, {
                id: item.id, title: item.title, measuredSizeBytes: BigInt(item.sizeBytes), measuredAt: time(item.measuredAt), chatId: item.processId ?? '',
        })),
        ...(s.host ? { hostLoad: create(SandboxHostLoadSchema, {
            cpus: s.host.cpus, loadAvg1m: s.host.loadAvg1m, totalMemoryBytes: bytes(s.host.totalMemBytes),
            availableMemoryBytes: bytes(s.host.availableMemBytes), busySandboxes: s.host.busySandboxes,
            maxBusy: s.host.maxBusy, minAvailableMemoryBytes: bytes(s.host.minAvailableMemBytes),
        }) } : {}),
    };
}

export function closeCheckMessage(c: SandboxCloseCheck): SandboxCloseCheckMessage {
    return create(SandboxCloseCheckSchema, {
        running: c.running.map(r => create(SandboxChatSchema, { chatId: r.processId, title: r.title ?? '', status: r.status })),
        waiting: c.waiting.map(w => create(SandboxChatSchema, {
            chatId: w.processId, title: w.title ?? '', status: 'waiting', waitingOnYou: true, pendingQuestions: w.questions,
        })),
        repos: c.repos.map(r => create(SandboxRepoCloseStateSchema, r)),
    });
}

export function pullRequestResultMessage(r: SandboxPullRequestResult): SandboxPullRequestResultMessage {
    return create(SandboxPullRequestResultSchema, {
        repo: r.name, outcome: OUTCOME[r.outcome] ?? SandboxPullRequestOutcome.UNSPECIFIED, url: r.url ?? '', error: r.error ?? '',
    });
}

export function applyResultMessage(r: SandboxApplyResult): SandboxApplyResultMessage {
    return create(SandboxApplyResultSchema, {
        repo: r.name, outcome: APPLY[r.outcome] ?? SandboxApplyOutcome.UNSPECIFIED, folder: r.folder ?? '', commit: r.commit ?? '', error: r.error ?? '',
    });
}

/**
 * A project thread as a SandboxThread. `localMachine` names this server for
 * a thread whose sandbox it hosts itself (its short host name).
 */
export function sandboxThreadMessage(t: RemoteProjectChat, localMachine = ''): SandboxThread {
    const local = !t.serverId || t.serverId === LOCAL_RUN_SERVER_ID;
    return create(SandboxThreadSchema, {
        id: t.id, projectId: t.projectId, serverId: t.serverId, serverLabel: t.serverLabel ?? '', sandboxId: t.sandboxId,
        workspaceId: t.workspaceId, title: t.title, state: THREAD[t.state] ?? SandboxThreadState.UNSPECIFIED, chatId: t.processId ?? '',
        error: t.error ?? '', skillSnapshotWarning: t.skillSnapshotWarning ?? '', createdAt: time(t.createdAt), updatedAt: time(t.updatedAt), online: t.online === true,
        baseUrl: t.baseUrl ?? '', branch: t.branch ?? '', keptBranches: t.keptBranches ?? [],
        pullRequests: (t.pullRequests ?? []).map(p => create(SandboxPullRequestSchema, {
            repo: p.name, url: p.url, number: numberFromUrl(p.url), state: p.state ? PR_STATE[p.state] : SandboxPullRequestState.UNSPECIFIED,
        })),
        setupFailures: (t.setupFailures ?? []).map(f => create(SandboxSetupFailureSchema, { repo: f.name, output: f.output ?? '' })),
        availableRepos: t.availableRepos ?? [],
        sandboxState: t.sandboxStatus === 'removed' ? SandboxState.REMOVED : t.sandboxStatus ? STATE[t.sandboxStatus] : SandboxState.UNSPECIFIED,
        chatStatus: t.chatStatus ?? '', chatLost: t.chatLost === true, brief: t.brief ?? '', activityAt: time(t.activityAt), pendingQuestions: t.pendingAskUserCount ?? 0, openDecisions: t.openDecisionCount ?? 0, needsYouNote: t.needsYouNote ?? '',
        lastReplyPreview: t.lastReplyPreview ?? '', liveStatus: t.liveStatus ?? '', lastOutputAt: time(t.lastOutputAt), resolvedAt: time(t.resolvedAt), usageLimitRetryAt: time(t.usageLimitRetryAt),
        sandboxChats: (t.sandboxChats ?? []).map(sandboxChatMessage), parentChatId: t.parentProcessId ?? '',
        artifacts: (t.artifacts ?? []).map(artifactMessage),
        report: t.report ? create(SandboxThreadReportSchema, {
            state: REPORT[t.report.state], reportedAt: time(t.report.reportedAt), reason: t.report.reason ?? '',
        }) : undefined,
        runLocation: sandboxRunLocation({
            serverId: t.serverId, machine: local ? localMachine : t.serverLabel || t.serverId,
            sandboxId: t.sandboxId, branch: t.keptBranches?.length ? t.keptBranches.join(', ') : t.branch, sandboxStatus: t.sandboxStatus, online: t.online,
        }),
        startup: startupMessage(t.startup), recordMs: BigInt(Math.max(0, Math.round(t.recordMs ?? 0))),
        chatQueuedAt: time(t.chatQueuedAt), chatStartedAt: time(t.chatStartedAt), unpushedCommits: t.unpushedCommits ?? 0,
    });
}

export function createSandboxRequestMessage(body: CreateSandboxRequest): Omit<CreateSandboxRequestMessage, '$typeName'> {
    return {
        repos: (body.repos ?? []).map(repoSpecMessage),
        available: (body.available ?? []).map(repoSpecMessage),
        title: body.title ?? '',
        origin: body.origin ? create(SandboxOriginSchema, {
            server: body.origin.server, project: body.origin.project ?? '', instructions: body.origin.instructions ?? '', label: body.origin.label ?? '',
        }) : undefined,
        requestId: body.requestId ?? '',
        firstChat: body.firstChat ? create(SandboxFirstChatSchema, {
            content: body.firstChat.content, mode: body.firstChat.mode ?? '', provider: body.firstChat.provider ?? '',
            model: body.firstChat.model ?? '', reasoningEffort: body.firstChat.reasoningEffort ?? '', effortTier: body.firstChat.effortTier ?? '',
            timeZone: body.firstChat.timeZone ?? '',
            autoCompact: body.firstChat.autoCompact ? create(SandboxAutoCompactSettingsSchema, { enabled: body.firstChat.autoCompact.enabled, thresholdTokens: BigInt(body.firstChat.autoCompact.thresholdTokens) }) : undefined,
            attachmentsJson: body.firstChat.attachments?.length ? JSON.stringify(body.firstChat.attachments) : '',
        }) : undefined,
        environmentId: body.environmentId ?? '',
        projectExtensions: body.projectExtensions ? projectExtensionsMessage(body.projectExtensions) : undefined,
        pluginSnapshotJson: body.pluginSnapshot ? JSON.stringify(body.pluginSnapshot) : '',
    };
}

function projectExtensionsMessage(x: SandboxProjectExtensions) {
    return create(SandboxProjectExtensionsSchema, {
        mcpServersJson: x.mcpServers && Object.keys(x.mcpServers).length ? JSON.stringify(x.mcpServers) : '',
        mcpOff: x.mcpOff ?? [], skillsOff: x.skillsOff ?? [],
        skills: (x.skills ?? []).map(skill => ({
            name: skill.name, files: skill.files.map(f => ({ path: f.path, content: Buffer.from(f.content, 'base64') })),
        })),
    });
}

function projectExtensionsJson(x: CreateSandboxRequestMessage['projectExtensions']): SandboxProjectExtensions | undefined {
    if (!x) {return undefined;}
    let mcpServers: Record<string, unknown> | undefined;
    try { mcpServers = x.mcpServersJson ? JSON.parse(x.mcpServersJson) as Record<string, unknown> : undefined; } catch { mcpServers = undefined; }
    return {
        ...(mcpServers ? { mcpServers } : {}),
        ...(x.mcpOff.length ? { mcpOff: [...x.mcpOff] } : {}),
        ...(x.skillsOff.length ? { skillsOff: [...x.skillsOff] } : {}),
        ...(x.skills.length ? { skills: x.skills.map(skill => ({
            name: skill.name, files: skill.files.map(f => ({ path: f.path, content: Buffer.from(f.content).toString('base64') })),
        })) } : {}),
    };
}

// ── message -> JSON (callers) ────────────────────────────────────────────────

const repoSpecJson = (r: SandboxRepoSpec): SandboxRepoRequest => ({
    url: r.url, ...opt('baseRef', r.baseRef), ...(r.readOnly ? { readOnly: true } : {}), ...opt('setupCommand', r.setupCommand),
});

export function createSandboxRequestJson(req: CreateSandboxRequestMessage): CreateSandboxRequest {
    let attachments: unknown[] | undefined;
    if (req.firstChat?.attachmentsJson) {
        try { attachments = JSON.parse(req.firstChat.attachmentsJson) as unknown[]; } catch { attachments = undefined; }
    }
    const fc = req.firstChat;
    let pluginSnapshot: CreateSandboxRequest['pluginSnapshot'];
    if (req.pluginSnapshotJson) {
        try {
            pluginSnapshot = parseSandboxPluginSnapshotJson(req.pluginSnapshotJson);
        } catch (error) {
            throw new ConnectError(`Invalid plugin snapshot: ${error instanceof Error ? error.message : String(error)}`, Code.InvalidArgument);
        }
    }
    return {
        repos: req.repos.map(repoSpecJson),
        ...(req.available.length ? { available: req.available.map(repoSpecJson) } : {}),
        ...opt('title', req.title),
        ...(req.origin ? { origin: {
            server: req.origin.server, ...opt('project', req.origin.project), ...opt('instructions', req.origin.instructions), ...opt('label', req.origin.label),
        } } : {}),
        ...opt('requestId', req.requestId),
        ...(fc ? { firstChat: {
            ...(fc.autoCompact ? { autoCompact: { enabled: fc.autoCompact.enabled, thresholdTokens: Number(fc.autoCompact.thresholdTokens) } } : {}),
            content: fc.content, ...opt('mode', fc.mode as 'ask' | 'autopilot' | ''), ...opt('provider', fc.provider), ...opt('model', fc.model),
            ...opt('reasoningEffort', fc.reasoningEffort), ...opt('effortTier', fc.effortTier), ...opt('timeZone', fc.timeZone), ...(attachments ? { attachments } : {}),
        } } : {}),
        ...opt('environmentId', req.environmentId),
        ...(req.projectExtensions ? { projectExtensions: projectExtensionsJson(req.projectExtensions) } : {}),
        ...(pluginSnapshot ? { pluginSnapshot } : {}),
    };
}

export function sandboxChatJson(c: SandboxChatMessage): SandboxChat {
    return {
        processId: c.chatId, ...opt('title', c.title), status: c.status, ...opt('promptPreview', c.promptPreview),
        ...opt('parentProcessId', c.parentChatId), ...opt('activityAt', iso(c.activityAt)), ...opt('endTime', iso(c.endTime)),
        ...(c.pendingQuestions ? { pendingAskUserCount: c.pendingQuestions } : {}), ...opt('pendingAskUserBatchId', c.pendingQuestionBatch),
        ...(c.openDecisions ? { openDecisionCount: c.openDecisions } : {}), ...opt('needsYouNote', c.needsYouNote),
        ...opt('lastReplyPreview', c.lastReplyPreview), ...opt('liveStatus', c.liveStatus), ...opt('lastOutputAt', iso(c.lastOutputAt)),
        ...opt('resolvedAt', iso(c.resolvedAt)), ...opt('restartResumeAt', iso(c.restartResumeAt)), ...opt('usageLimitRetryAt', iso(c.usageLimitRetryAt)),
        ...opt('usageLimitProvider', c.usageLimitProvider),
        ...artifactsJson(c.artifacts), ...opt('startedAt', iso(c.startedAt)),
    };
}

const pullRequestJson = (p: SandboxPullRequestMessage): SandboxPullRequest => ({
    url: p.url, id: Number(p.number), ...(p.state ? { state: PR_STATE_JSON[p.state] } : {}), ...opt('stateAt', iso(p.stateAt)),
});

/** A full sandbox (`SandboxInfo`) from CreateSandbox, GetSandbox or ListSandboxes with an origin. */
export function sandboxJson(s: Sandbox): SandboxInfo {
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
            server: s.origin.server, ...opt('project', s.origin.project), ...opt('instructions', s.origin.instructions), ...opt('label', s.origin.label),
        } } : {}),
        createdAt: iso(s.createdAt) ?? '', updatedAt: iso(s.updatedAt) ?? iso(s.activityAt) ?? '',
        ...opt('error', s.error), ...opt('parkedAt', iso(s.parkedAt)), ...opt('requestId', s.requestId),
        ...(s.sizeBytes ? { sizeBytes: Number(s.sizeBytes) } : {}),
        chats: s.chats.map(sandboxChatJson),
        ...(s.firstChat ? { firstChat: {
            state: FIRST_CHAT_JSON[s.firstChat.state as keyof typeof FIRST_CHAT_JSON] ?? 'pending',
            ...opt('processId', s.firstChat.chatId), ...opt('error', s.firstChat.error), ...opt('queuedAt', iso(s.firstChat.queuedAt)),
        } } : {}),
        ...startupJson(s.startup),
        ...(s.unpushedCommits ? { unpushedCommits: s.unpushedCommits } : {}),
        ...(s.local ? { local: true } : {}),
        ...opt('environmentId', s.environmentId),
    };
}

export function capacityJson(c: GetSandboxCapacityResponse): SandboxManagerStatus {
    return {
        version: 1,
        state: CAPACITY_JSON[c.state as keyof typeof CAPACITY_JSON] ?? 'ok',
        enabled: c.enabled,
        capacity: { max: c.max, active: c.active, preparing: c.preparing, parked: c.parked },
        perRepo: { default: c.maxPerRepo, usage: c.repoUsage.map(u => ({ repo: u.repo, active: u.active, limit: u.limit })) },
        disk: {
            location: c.location, ...(c.freeBytesKnown || c.freeBytes ? { freeBytes: Number(c.freeBytes) } : {}),
            minFreeBytes: Number(c.minFreeBytes), cacheBytes: Number(c.cacheBytes),
        },
        ...(c.diskWarningsEnabled || c.diskWarningHostName ? { diskWarnings: {
            enabled: c.diskWarningsEnabled, hostName: c.diskWarningHostName, lowFree: c.diskWarningLowFree,
            minFreeBytes: Number(c.diskWarningMinFreeBytes), maxSandboxBytes: Number(c.diskWarningMaxSandboxBytes),
            largest: c.largestSandboxes.map(item => ({ id: item.id, title: item.title, sizeBytes: Number(item.measuredSizeBytes),
                measuredAt: iso(item.measuredAt) ?? '', ...(item.chatId ? { processId: item.chatId } : {}) })),
        } } : {}),
        cachedRepos: c.cachedRepos.map(r => ({ repo: r.repo, ...opt('lastFetchAt', iso(r.lastFetchAt)) })),
        auth: c.signIns.map(a => ({ host: a.host, ok: a.ok, ...(a.how ? { how: a.how as 'account' | 'gh' | 'az' | 'git' } : {}) })),
        // Older servers send no load; a 0-CPU load is no reading.
        ...(c.hostLoad?.cpus ? { host: {
            cpus: c.hostLoad.cpus, loadAvg1m: c.hostLoad.loadAvg1m, totalMemBytes: Number(c.hostLoad.totalMemoryBytes),
            ...(c.hostLoad.availableMemoryBytes ? { availableMemBytes: Number(c.hostLoad.availableMemoryBytes) } : {}),
            busySandboxes: c.hostLoad.busySandboxes, maxBusy: c.hostLoad.maxBusy, minAvailableMemBytes: Number(c.hostLoad.minAvailableMemoryBytes),
        } } : {}),
    };
}

export function closeCheckJson(c: SandboxCloseCheckMessage): SandboxCloseCheck {
    return {
        running: c.running.map(r => ({ processId: r.chatId, ...opt('title', r.title), status: r.status })),
        waiting: c.waiting.map(w => ({ processId: w.chatId, ...opt('title', w.title), questions: w.pendingQuestions })),
        repos: c.repos.map(r => ({ name: r.name, uncommitted: r.uncommitted, unpushedCommits: r.unpushedCommits, ...(r.unreadable ? { unreadable: true } : {}) })),
    };
}

export function sandboxThreadJson(t: SandboxThread): RemoteProjectChat {
    return {
        id: t.id, projectId: t.projectId, serverId: t.serverId, ...opt('serverLabel', t.serverLabel), sandboxId: t.sandboxId,
        workspaceId: t.workspaceId, title: t.title, state: THREAD_JSON[t.state as keyof typeof THREAD_JSON] ?? 'uncertain',
        ...opt('processId', t.chatId), ...opt('error', t.error), ...opt('skillSnapshotWarning', t.skillSnapshotWarning), createdAt: iso(t.createdAt) ?? '', updatedAt: iso(t.updatedAt) ?? '',
        // Always set: false tells the dashboard the host is offline (not just unknown).
        online: t.online, ...opt('baseUrl', t.baseUrl), ...opt('branch', t.branch),
        ...(t.keptBranches.length ? { keptBranches: [...t.keptBranches] } : {}),
        ...(t.pullRequests.length ? { pullRequests: t.pullRequests.map(p => ({
            name: p.repo, url: p.url, ...(p.state ? { state: PR_STATE_JSON[p.state] } : {}),
        })) } : {}),
        ...(t.setupFailures.length ? { setupFailures: t.setupFailures.map(f => ({ name: f.repo, ...opt('output', f.output) })) } : {}),
        ...(t.availableRepos.length ? { availableRepos: t.availableRepos } : {}),
        ...(t.sandboxState === SandboxState.REMOVED ? { sandboxStatus: 'removed' as const }
            : t.sandboxState ? { sandboxStatus: STATE_JSON[t.sandboxState as keyof typeof STATE_JSON] } : {}),
        ...opt('chatStatus', t.chatStatus), ...(t.chatLost ? { chatLost: true } : {}), ...opt('brief', t.brief), ...opt('activityAt', iso(t.activityAt)),
        ...(t.pendingQuestions ? { pendingAskUserCount: t.pendingQuestions } : {}),
        ...(t.openDecisions ? { openDecisionCount: t.openDecisions } : {}), ...opt('needsYouNote', t.needsYouNote),
        ...opt('lastReplyPreview', t.lastReplyPreview), ...opt('liveStatus', t.liveStatus), ...opt('lastOutputAt', iso(t.lastOutputAt)), ...opt('resolvedAt', iso(t.resolvedAt)), ...opt('usageLimitRetryAt', iso(t.usageLimitRetryAt)),
        ...(t.sandboxChats.length ? { sandboxChats: t.sandboxChats.map(sandboxChatJson) } : {}),
        ...opt('parentProcessId', t.parentChatId), ...artifactsJson(t.artifacts),
        ...(t.report ? { report: {
            state: REPORT_JSON[t.report.state as keyof typeof REPORT_JSON] ?? 'watching',
            ...opt('reportedAt', iso(t.report.reportedAt)), ...opt('reason', t.report.reason),
        } } : {}),
        ...startupJson(t.startup), ...(t.recordMs ? { recordMs: Number(t.recordMs) } : {}),
        ...opt('chatQueuedAt', iso(t.chatQueuedAt)), ...opt('chatStartedAt', iso(t.chatStartedAt)),
        ...(t.unpushedCommits ? { unpushedCommits: t.unpushedCommits } : {}),
    };
}
