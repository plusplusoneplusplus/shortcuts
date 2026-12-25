/**
 * A stand-in for the SandboxService of another CoC server, answered from a
 * sandbox host of this process: the calls Node makes to other servers
 * (`servers/sandbox-actions.ts`, `sandboxes/remote-project-chats.ts`). The real
 * service is only in coc-server (`rust/server/src/services/sandbox_service.rs`).
 */
import { Code, ConnectError, type ConnectRouter } from '@connectrpc/connect';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import {
    SandboxArtifactSchema, SandboxCachedRepoSchema, SandboxCapacityState, SandboxChatSchema, SandboxCloseCheckSchema, SandboxDiskUsageSchema,
    SandboxFirstChatState, SandboxFirstChatStatusSchema, SandboxHostLoadSchema, SandboxHostSignInSchema, SandboxOriginSchema,
    SandboxPullRequestSchema, SandboxPullRequestState, SandboxRepoCloseStateSchema, SandboxRepoSchema, SandboxRepoSpecSchema, SandboxRepoUsageSchema,
    SandboxSchema, SandboxService, SandboxSetupSchema, SandboxStartupSchema, SandboxStartupStepSchema, SandboxState, type GetSandboxCapacityResponse,
    type Sandbox, type SandboxArtifact as SandboxArtifactMessage, type SandboxChat as SandboxChatMessage,
    type SandboxCloseCheck as SandboxCloseCheckMessage, type SandboxPullRequest as SandboxPullRequestMessage, type SandboxRepoSpec,
    type SandboxStartup as SandboxStartupMessage,
} from '@plusplusoneplusplus/coc-api';
import type {
    SandboxChat, SandboxCloseCheck, SandboxInfo, SandboxManagerStatus, SandboxOverviewRow, SandboxPullRequest, SandboxRepoRequest, SandboxStartup,
} from '@plusplusoneplusplus/coc-shared/coc';
import { parsePullRequestUrl } from '@plusplusoneplusplus/coc-native';
import { SandboxError, type SandboxService as SandboxHost } from '../../src/server/sandboxes/sandbox-service';

const STATE = { preparing: SandboxState.PREPARING, ready: SandboxState.READY, failed: SandboxState.FAILED, parked: SandboxState.PARKED } as const;
const PR_STATE = {
    open: SandboxPullRequestState.OPEN, draft: SandboxPullRequestState.DRAFT, merged: SandboxPullRequestState.MERGED, closed: SandboxPullRequestState.CLOSED,
} as const;
const CAPACITY = {
    'ok': SandboxCapacityState.OK, 'full': SandboxCapacityState.FULL, 'low-disk': SandboxCapacityState.LOW_DISK, 'hosting-off': SandboxCapacityState.OFF,
} as const;
const FIRST_CHAT = { pending: SandboxFirstChatState.PENDING, started: SandboxFirstChatState.STARTED, failed: SandboxFirstChatState.FAILED } as const;

const time = (iso?: string): Timestamp | undefined => {
    const ms = iso ? Date.parse(iso) : NaN;
    return Number.isFinite(ms) ? timestampFromDate(new Date(ms)) : undefined;
};
const bytes = (n?: number) => BigInt(Math.max(0, Math.round(n ?? 0)));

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

const artifactMessage = (a: NonNullable<SandboxChat['artifacts']>[number]): SandboxArtifactMessage => create(SandboxArtifactSchema, { id: a.id, title: a.title, kind: a.kind, updatedAt: time(a.updatedAt) });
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
            server: s.origin.server, project: s.origin.project ?? '', instructions: s.origin.instructions ?? '', label: s.origin.label ?? '',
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

const CODE: Record<number, Code> = {
    400: Code.InvalidArgument, 403: Code.PermissionDenied, 404: Code.NotFound, 409: Code.FailedPrecondition,
    429: Code.ResourceExhausted, 502: Code.Unavailable, 503: Code.Unavailable, 507: Code.ResourceExhausted,
};

async function run<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        throw error instanceof SandboxError ? new ConnectError(error.message, CODE[error.status] ?? Code.Internal) : error;
    }
}

export function registerSandboxHost(router: ConnectRouter, deps: { readonly host: SandboxHost }): void {
    router.service(SandboxService, {
        listSandboxes: req => run(async () => ({
            sandboxes: req.origin ? (await deps.host.list(req.origin)).map(sandboxMessage) : (await deps.host.overview()).map(sandboxOverviewMessage),
        })),
        getSandbox: req => run(async () => {
            const sandbox = await deps.host.get(req.id);
            if (!sandbox || sandbox.status === 'removed') {throw new ConnectError('Sandbox not found', Code.NotFound);}
            return { sandbox: sandboxMessage(sandbox), closeCheck: req.closeCheck ? closeCheckMessage(await deps.host.closeCheck(req.id)) : undefined };
        }),
        updateSandbox: req => run(async () => ({ sandbox: sandboxMessage(await deps.host.park(req.sandbox!.id, { stopChats: req.stopChats })) })),
        deleteSandbox: req => run(async () => ({ sandbox: sandboxMessage(await deps.host.remove(req.id, { force: req.force, purge: req.purge })) })),
    });
}
