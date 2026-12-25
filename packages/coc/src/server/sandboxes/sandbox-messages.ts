/**
 * What another server's SandboxService answers, as the sandbox records this
 * server works in (`SandboxInfo`, `SandboxManagerStatus` from coc-shared).
 */
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import {
    SandboxCapacityState, SandboxFirstChatState, SandboxPullRequestState, SandboxState,
    type GetSandboxCapacityResponse, type Sandbox, type SandboxArtifact as SandboxArtifactMessage, type SandboxChat as SandboxChatMessage,
    type SandboxPullRequest as SandboxPullRequestMessage, type SandboxStartup as SandboxStartupMessage,
} from '@plusplusoneplusplus/coc-api';
import type { SandboxChat, SandboxInfo, SandboxManagerStatus, SandboxPullRequest, SandboxStartup, SandboxStartupStepName } from '@plusplusoneplusplus/coc-shared/coc';

type SandboxArtifactJson = { id: string; title: string; kind: string; updatedAt?: string };

const STATE = {
    [SandboxState.PREPARING]: 'preparing', [SandboxState.READY]: 'ready', [SandboxState.FAILED]: 'failed', [SandboxState.PARKED]: 'parked',
} as const;
const PR_STATE = {
    [SandboxPullRequestState.OPEN]: 'open', [SandboxPullRequestState.DRAFT]: 'draft', [SandboxPullRequestState.MERGED]: 'merged', [SandboxPullRequestState.CLOSED]: 'closed',
} as const;
const CAPACITY = {
    [SandboxCapacityState.OK]: 'ok', [SandboxCapacityState.FULL]: 'full', [SandboxCapacityState.LOW_DISK]: 'low-disk', [SandboxCapacityState.OFF]: 'hosting-off',
} as const;
const FIRST_CHAT = {
    [SandboxFirstChatState.PENDING]: 'pending', [SandboxFirstChatState.STARTED]: 'started', [SandboxFirstChatState.FAILED]: 'failed',
} as const;

const iso = (t?: Timestamp): string | undefined => (t ? timestampDate(t).toISOString() : undefined);
const opt = <K extends string, V>(key: K, value: V | undefined | ''): { [P in K]?: V } =>
    (value === undefined || value === '' ? {} : { [key]: value }) as { [P in K]?: V };

const artifactsJson = (list: readonly SandboxArtifactMessage[]): { artifacts?: SandboxArtifactJson[] } =>
    (list.length ? { artifacts: list.map(a => ({ id: a.id, title: a.title, kind: a.kind, ...opt('updatedAt', iso(a.updatedAt)) })) } : {});

const STARTUP_STEPS: readonly SandboxStartupStepName[] = ['slot', 'clone', 'fetch', 'base', 'worktree', 'submodules', 'copy', 'setup', 'finish', 'warm'];

/** Preparation timings from a host; steps this server doesn't know are dropped. */
function startupJson(s: SandboxStartupMessage | undefined): { startup?: SandboxStartup } {
    if (!s) return {};
    const steps = s.steps
        .filter(step => (STARTUP_STEPS as readonly string[]).includes(step.step))
        .map(step => ({
            step: step.step as SandboxStartupStepName, ...opt('repo', step.repo), ms: Number(step.durationMs),
            ...(step.failed ? { failed: true } : {}),
        }));
    return { startup: { steps, ...(s.totalMs ? { totalMs: Number(s.totalMs) } : {}) } };
}

function sandboxChatJson(c: SandboxChatMessage): SandboxChat {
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
    url: p.url, id: Number(p.number), ...(p.state ? { state: PR_STATE[p.state] } : {}), ...opt('stateAt', iso(p.stateAt)),
});

/** A full sandbox (`SandboxInfo`) from CreateSandbox, GetSandbox or ListSandboxes with an origin. */
export function sandboxJson(s: Sandbox): SandboxInfo {
    return {
        id: s.id, title: s.title, status: STATE[s.state as keyof typeof STATE] ?? 'removed', workspaceId: s.workspaceId,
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
            state: FIRST_CHAT[s.firstChat.state as keyof typeof FIRST_CHAT] ?? 'pending',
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
        state: CAPACITY[c.state as keyof typeof CAPACITY] ?? 'ok',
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
