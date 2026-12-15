import type {
    GitCommitRef,
    GitPullRequest,
    GitPullRequestCommentThread,
    GitPullRequestCompletionOptions,
    GitPullRequestStatus,
    GitStatus,
    IdentityRefWithVote,
} from 'azure-devops-node-api/interfaces/GitInterfaces';
import {
    GitPullRequestMergeStrategy,
    PullRequestAsyncStatus,
    PullRequestStatus as AdoPrStatus,
} from './contracts';
import type { IPullRequestsService } from '../providers/interfaces';
import type {
    CheckStatus,
    Comment,
    CommentThread,
    CreatePullRequestInput,
    Identity,
    PullRequest,
    PullRequestAutoMerge,
    PullRequestCheck,
    PullRequestCommit,
    PullRequestStatus,
    Reviewer,
    ReviewVote,
    SearchCriteria,
    UpdatePullRequestInput,
    CheckLog,
    CreateReviewThreadInput,
    MergePullRequestInput,
    MergePullRequestResult,
    ReviewCommentPosition,
    ReviewEvent,
    CommentThreadStatus,
    SubmitReviewInput,
    SubmittedReview,
} from '../providers/types';
import { PullRequestPreconditionError } from '../providers/types';
import type { AdoPullRequestsService } from './pull-requests-service';
import { GitStatusState, VersionControlChangeType } from './pull-requests-service';
import { loadNativeGit } from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';

// ── mapping helpers ──────────────────────────────────────────

/**
 * Priority: _links.web.href > constructed from repository.webUrl > converted from API URL > empty.
 */
function resolveWebUrl(pr: GitPullRequest): string {
    if (pr._links?.web?.href) {
        return pr._links.web.href;
    }
    if (pr.repository?.webUrl && pr.pullRequestId != null) {
        return `${pr.repository.webUrl}/pullrequest/${pr.pullRequestId}`;
    }
    // Convert API URL pattern to web URL:
    //   .../org/proj/_apis/git/repositories/<guid>/pullRequests/<id>
    //   → .../org/proj/_git/<repoName>/pullrequest/<id>
    if (pr.url && pr.repository?.name && pr.pullRequestId != null) {
        const apiPrefix = pr.url.match(/^(https?:\/\/.+?\/.+?\/.+?)\/_apis\/git\/repositories\//);
        if (apiPrefix) {
            return `${apiPrefix[1]}/_git/${pr.repository.name}/pullrequest/${pr.pullRequestId}`;
        }
    }
    return pr.url ?? '';
}

function mapAdoVoteToReviewVote(vote: number | undefined): ReviewVote {
    switch (vote) {
        case 10: return 'approved';
        case 5:  return 'approved-with-suggestions';
        case -10: return 'rejected';
        case -5: return 'waiting-for-author';
        default: return 'no-vote';
    }
}

function mapAdoStatusToPrStatus(status: number | undefined): PullRequestStatus {
    switch (status) {
        case AdoPrStatus.Active:    return 'open';
        case AdoPrStatus.Completed: return 'merged';
        case AdoPrStatus.Abandoned: return 'closed';
        default:                    return 'open';
    }
}

function mapAdoIdentity(ref: { id?: string; displayName?: string; uniqueName?: string; imageUrl?: string } | undefined): Identity {
    return {
        id: ref?.id ?? '',
        displayName: ref?.displayName ?? '',
        email: ref?.uniqueName,
        avatarUrl: ref?.imageUrl,
    };
}

function mapAdoReviewer(r: IdentityRefWithVote): Reviewer {
    return {
        identity: mapAdoIdentity(r),
        vote: mapAdoVoteToReviewVote(r.vote),
        isRequired: r.isRequired ?? false,
    };
}

function stripBranchPrefix(ref: string | undefined): string {
    return (ref ?? '').replace(/^refs\/heads\//, '');
}

function firstLine(message: string | undefined): string {
    return (message ?? '').split(/\r?\n/, 1)[0] ?? '';
}

function mapAdoMergeMethod(options: GitPullRequestCompletionOptions | undefined): string | undefined {
    if (!options) { return undefined; }
    switch (options.mergeStrategy) {
        case GitPullRequestMergeStrategy.NoFastForward: return 'merge';
        case GitPullRequestMergeStrategy.Squash:        return 'squash';
        case GitPullRequestMergeStrategy.Rebase:        return 'rebase';
        case GitPullRequestMergeStrategy.RebaseMerge:   return 'rebase-merge';
        // mergeStrategy is deprecated in favour of itself but older payloads may
        // only carry the squashMerge flag.
        default: return options.squashMerge ? 'squash' : undefined;
    }
}

/**
 * Map an ADO PR's auto-complete fields into the canonical `PullRequestAutoMerge`
 * shape. Auto-complete is enabled when `autoCompleteSetBy` is present; the async
 * `mergeStatus` then decides the lifecycle state:
 *   - Queued                → queued
 *   - Conflicts             → blocked (conflicts)
 *   - RejectedByPolicy      → blocked (pending-review)
 *   - Failure               → blocked
 *   - NotSet / Succeeded    → armed (waiting on policies / merge preview clean)
 */
export function mapAdoAutoMerge(pr: GitPullRequest): PullRequestAutoMerge {
    if (!pr.autoCompleteSetBy) {
        return { enabled: false, state: 'not-enabled' };
    }
    const base: PullRequestAutoMerge = {
        enabled: true,
        state: 'armed',
        enabledBy: mapAdoIdentity(pr.autoCompleteSetBy),
        mergeMethod: mapAdoMergeMethod(pr.completionOptions),
    };
    switch (pr.mergeStatus) {
        case PullRequestAsyncStatus.Queued:
            return { ...base, state: 'queued' };
        case PullRequestAsyncStatus.Conflicts:
            return { ...base, state: 'blocked', blockedReason: 'conflicts' };
        case PullRequestAsyncStatus.RejectedByPolicy:
            return { ...base, state: 'blocked', blockedReason: 'pending-review' };
        case PullRequestAsyncStatus.Failure:
            return { ...base, state: 'blocked', blockedReason: 'blocked' };
        default:
            return base;
    }
}

function mapAdoPullRequest(pr: GitPullRequest, repositoryId: string): PullRequest {
    const isDraft = pr.isDraft ?? false;
    const lifecycle = mapAdoStatusToPrStatus(pr.status);
    const status = isDraft && lifecycle === 'open' ? 'draft' : lifecycle;
    return {
        id: pr.pullRequestId ?? 0,
        number: pr.pullRequestId ?? 0,
        title: pr.title ?? '',
        description: pr.description ?? '',
        author: mapAdoIdentity(pr.createdBy),
        sourceBranch: stripBranchPrefix(pr.sourceRefName),
        targetBranch: stripBranchPrefix(pr.targetRefName),
        status,
        isDraft,
        createdAt: pr.creationDate ? new Date(pr.creationDate) : new Date(0),
        updatedAt: pr.creationDate ? new Date(pr.creationDate) : new Date(0),
        mergedAt: pr.closedDate && status === 'merged' ? new Date(pr.closedDate) : undefined,
        closedAt: pr.closedDate && status === 'closed' ? new Date(pr.closedDate) : undefined,
        url: resolveWebUrl(pr),
        repositoryId,
        reviewers: (pr.reviewers ?? []).map(mapAdoReviewer),
        labels: (pr.labels ?? []).map((l: { name?: string }) => l.name ?? '').filter(Boolean),
        headSha: pr.lastMergeSourceCommit?.commitId,
        baseSha: pr.lastMergeTargetCommit?.commitId,
        mergeability: pr.mergeStatus === PullRequestAsyncStatus.Conflicts
            ? { state: 'conflicting' }
            : pr.mergeStatus === PullRequestAsyncStatus.Succeeded
                ? { state: 'mergeable' }
                : pr.mergeStatus === PullRequestAsyncStatus.RejectedByPolicy || pr.mergeStatus === PullRequestAsyncStatus.Failure
                    ? { state: 'blocked', blockedReason: 'Provider policy or merge preview failure requires attention' }
                    : { state: 'unknown' },
        autoMerge: mapAdoAutoMerge(pr),
        raw: pr,
    };
}

function mapAdoCommitIdentity(
    user: { name?: string; email?: string; imageUrl?: string } | undefined,
): Identity {
    return {
        id: '',
        displayName: user?.name ?? '',
        email: user?.email,
        avatarUrl: user?.imageUrl,
    };
}

function mapAdoCommit(commit: GitCommitRef): PullRequestCommit {
    const sha = commit.commitId ?? '';
    const message = commit.comment ?? '';
    const authoredAt = commit.author?.date ? new Date(commit.author.date) : new Date(0);
    const committedAt = commit.committer?.date ? new Date(commit.committer.date) : authoredAt;
    return {
        id: sha,
        shortId: sha.slice(0, 7),
        message,
        subject: firstLine(message),
        author: mapAdoCommitIdentity(commit.author),
        committer: mapAdoCommitIdentity(commit.committer),
        authoredAt,
        committedAt,
        url: commit.remoteUrl ?? commit.url,
        raw: commit,
    };
}

function mapAdoComment(c: { id?: number; author?: { id?: string; displayName?: string; uniqueName?: string; imageUrl?: string }; content?: string; publishedDate?: Date; lastUpdatedDate?: Date; _links?: { self?: { href?: string } } }): Comment {
    return {
        id: c.id ?? 0,
        author: mapAdoIdentity(c.author),
        body: c.content ?? '',
        createdAt: c.publishedDate ? new Date(c.publishedDate) : new Date(0),
        updatedAt: c.lastUpdatedDate ? new Date(c.lastUpdatedDate) : undefined,
        url: c._links?.self?.href,
    };
}

interface AdoThreadContextLocation {
    line?: number;
    offset?: number;
}

interface AdoThreadContextShape {
    filePath?: string;
    rightFileStart?: AdoThreadContextLocation;
    rightFileEnd?: AdoThreadContextLocation;
    leftFileStart?: AdoThreadContextLocation;
    leftFileEnd?: AdoThreadContextLocation;
}

function mapAdoThreadContext(t: GitPullRequestCommentThread): CommentThread['threadContext'] | undefined {
    const context = (t as { threadContext?: AdoThreadContextShape }).threadContext;
    if (!context) return undefined;
    const rightLine = context.rightFileEnd?.line ?? context.rightFileStart?.line;
    const leftLine = context.leftFileEnd?.line ?? context.leftFileStart?.line;
    const line = rightLine ?? leftLine;
    if (!context.filePath && line == null) return undefined;
    return {
        filePath: context.filePath,
        line,
        startLine: context.rightFileStart?.line ?? context.leftFileStart?.line,
        endLine: context.rightFileEnd?.line ?? context.leftFileEnd?.line ?? line,
        side: rightLine != null ? 'right' : leftLine != null ? 'left' : 'unknown',
    };
}

function mapAdoStatusState(state: number | undefined): CheckStatus {
    switch (state) {
        case GitStatusState.Pending:            return 'running';
        case GitStatusState.Succeeded:          return 'success';
        case GitStatusState.Failed:             return 'failure';
        case GitStatusState.Error:              return 'failure';
        case GitStatusState.NotApplicable:      return 'skipped';
        case GitStatusState.PartiallySucceeded: return 'warning';
        case GitStatusState.NotSet:             return 'pending';
        default:                                return 'unknown';
    }
}

function adoStatusName(status: GitStatus): string {
    const ctx = status.context;
    if (!ctx) return `status-${status.id ?? 0}`;
    if (ctx.genre && ctx.name) return `${ctx.genre}/${ctx.name}`;
    return ctx.name ?? ctx.genre ?? `status-${status.id ?? 0}`;
}

function mapAdoCheck(
    status: GitPullRequestStatus | GitStatus,
    source: 'check' | 'status',
    idPrefix: string,
): PullRequestCheck {
    const createdAt = status.creationDate ? new Date(status.creationDate) : undefined;
    const updatedAt = status.updatedDate ? new Date(status.updatedDate) : undefined;
    return {
        id: `${idPrefix}-${status.id ?? 0}`,
        name: adoStatusName(status),
        group: status.context?.genre ?? undefined,
        status: mapAdoStatusState(status.state),
        source,
        description: status.description ?? undefined,
        detailsUrl: status.targetUrl ?? undefined,
        startedAt: createdAt,
        completedAt: updatedAt,
        durationMs:
            createdAt && updatedAt
                ? Math.max(0, updatedAt.getTime() - createdAt.getTime())
                : undefined,
        raw: status,
    };
}

/** `PolicyTypes` id of the Build (build validation) policy. */
const ADO_BUILD_POLICY_TYPE = '0609b952-1397-4640-95ec-e00a01b2c241';

const POLICY_STATUS: Record<string, CheckStatus> = {
    queued: 'pending', running: 'running', approved: 'success', rejected: 'failure', broken: 'failure',
};
const POLICY_STATUS_BY_NUMBER = ['queued', 'running', 'approved', 'rejected', 'notApplicable', 'broken'];

interface AdoPolicyEvaluation {
    evaluationId?: string;
    status?: string | number;
    startedDate?: string | Date;
    completedDate?: string | Date;
    configuration?: {
        id?: number;
        isEnabled?: boolean;
        isBlocking?: boolean;
        type?: { id?: string; displayName?: string };
        settings?: { displayName?: string | null; buildDefinitionId?: number };
    };
    context?: { buildId?: number; isExpired?: boolean; buildDefinitionName?: string } | null;
}

/** `https://dev.azure.com/org/project` from the PR's repository web URL. */
function adoProjectWebUrl(pr: GitPullRequest): string | undefined {
    const web = pr.repository?.webUrl;
    const at = web?.indexOf('/_git/') ?? -1;
    return web && at > 0 ? web.slice(0, at) : undefined;
}

/**
 * A build validation policy evaluation as a check, or null for other policy
 * types (reviewers, work items, comments, status policies, which post their own
 * PR statuses) and for disabled or not-applicable ones. Build validation runs
 * show only here: Azure Pipelines does not post them as PR statuses.
 */
export function mapAdoPolicyCheck(evaluation: AdoPolicyEvaluation, projectWebUrl?: string): PullRequestCheck | null {
    const config = evaluation.configuration;
    const isBuild = config?.type?.id === ADO_BUILD_POLICY_TYPE || config?.settings?.buildDefinitionId !== undefined;
    if (!config || !isBuild || config.isEnabled === false) return null;
    const statusName = typeof evaluation.status === 'number' ? POLICY_STATUS_BY_NUMBER[evaluation.status] : evaluation.status;
    if (!statusName || statusName === 'notApplicable') return null;
    const expired = evaluation.context?.isExpired === true;
    const status: CheckStatus = expired ? 'warning' : POLICY_STATUS[statusName] ?? 'unknown';
    const startedAt = evaluation.startedDate ? new Date(evaluation.startedDate) : undefined;
    const completedAt = evaluation.completedDate ? new Date(evaluation.completedDate) : undefined;
    const buildId = evaluation.context?.buildId;
    const notes = [expired ? 'Expired, queue it again' : '', config.isBlocking === false ? 'Optional' : ''].filter(Boolean);
    return {
        id: `policy-${evaluation.evaluationId ?? config.id ?? 0}`,
        name: config.settings?.displayName || evaluation.context?.buildDefinitionName || config.type?.displayName || 'Build',
        group: 'Build validation',
        status,
        source: 'check',
        ...(notes.length ? { description: notes.join(' · ') } : {}),
        ...(buildId && projectWebUrl ? { detailsUrl: `${projectWebUrl}/_build/results?buildId=${buildId}` } : {}),
        startedAt,
        completedAt,
        durationMs: startedAt && completedAt ? Math.max(0, completedAt.getTime() - startedAt.getTime()) : undefined,
        raw: evaluation,
    };
}

function dedupeChecks(checks: PullRequestCheck[]): PullRequestCheck[] {
    // Keep the most recently updated entry per (source, name) — ADO can post
    // multiple status records per context across retries.
    const byKey = new Map<string, PullRequestCheck>();
    for (const check of checks) {
        const key = `${check.source}::${check.name.toLowerCase()}`;
        const existing = byKey.get(key);
        if (!existing) {
            byKey.set(key, check);
            continue;
        }
        const a = existing.completedAt?.getTime() ?? existing.startedAt?.getTime() ?? 0;
        const b = check.completedAt?.getTime() ?? check.startedAt?.getTime() ?? 0;
        if (b >= a) byKey.set(key, check);
    }
    return Array.from(byKey.values());
}

function mapAdoThread(t: GitPullRequestCommentThread): CommentThread {
    const statusMap: Record<number, CommentThread['status']> = {
        1: 'active',
        2: 'resolved',
        3: 'wont-fix',
        4: 'closed',
        5: 'by-design',
        6: 'pending',
    };
    // CommentType 3 = system: votes, policy and push notes ADO writes itself.
    const comments = t.comments ?? [];
    const system = comments.length > 0 && comments.every(c => (c as { commentType?: unknown }).commentType === 3
        || (c as { commentType?: unknown }).commentType === 'system');
    return {
        id: t.id ?? 0,
        comments: comments.map((c: Parameters<typeof mapAdoComment>[0]) => mapAdoComment(c)),
        status: statusMap[t.status ?? 0] ?? 'unknown',
        createdAt: t.publishedDate ? new Date(t.publishedDate) : new Date(0),
        threadContext: mapAdoThreadContext(t),
        kind: system ? 'system' : 'discussion',
        canReply: !system,
        canResolve: !system,
    };
}

// ── adapter ──────────────────────────────────────────────────

/**
 * How long one PR read is shared. The composer asks for a PR's detail,
 * reviewers and checks in one burst; all three are answered from a single
 * `GET pullrequests/{id}` instead of three requests.
 */
const PR_READ_SHARE_MS = 5_000;

// ── review writes, check logs, merge ─────────────────────────

/** ADO `threadContext` for a position: `/path` and 1-based lines on one side. */
function adoThreadContext(position: ReviewCommentPosition): AdoThreadContextShape {
    const end = position.endLine;
    const start = position.startLine && position.startLine > 0 ? position.startLine : end;
    const filePath = `/${position.filePath.replace(/^\/+/, '')}`;
    return position.side === 'left'
        ? { filePath, leftFileStart: { line: start, offset: 1 }, leftFileEnd: { line: end, offset: 1 } }
        : { filePath, rightFileStart: { line: start, offset: 1 }, rightFileEnd: { line: end, offset: 1 } };
}

/** A new active thread with one text comment. */
function adoNewThread(body: string, position?: ReviewCommentPosition): GitPullRequestCommentThread {
    return {
        comments: [{ content: body, commentType: 1 }],
        // CommentThreadStatus.Active
        status: 1,
        ...(position ? { threadContext: adoThreadContext(position) } : {}),
    } as unknown as GitPullRequestCommentThread;
}

const REVIEW_VOTE: Record<ReviewEvent, number | undefined> = {
    'approve': 10,
    'approve-with-suggestions': 5,
    'request-changes': -5,
    'reject': -10,
    'reset-vote': 0,
    'comment': undefined,
};

/** ADO CommentThreadStatus numbers. */
const ADO_THREAD_STATUS: Record<CommentThreadStatus, number> = {
    'active': 1, 'resolved': 2, 'wont-fix': 3, 'closed': 4, 'by-design': 5, 'pending': 6,
};

/** `buildId` from an Azure Pipelines results URL (`..._build/results?buildId=42`). */
export function adoBuildIdFromUrl(url: string | undefined): number | undefined {
    if (!url) return undefined;
    const match = /[?&]buildId=(\d+)/i.exec(url) ?? /\/_build\/results\/(\d+)/i.exec(url) ?? /\/builds\/(\d+)(?:[/?#]|$)/i.exec(url);
    return match ? Number(match[1]) : undefined;
}

/** `2026-12-15T02:01:33.1234567Z ` at the start of an Azure Pipelines log line. */
const LOG_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/;

interface AdoTimelineRecord {
    name?: string;
    type?: string;
    result?: string | number | null;
    log?: { id?: number } | null;
    order?: number;
    finishTime?: string | Date | null;
}

/** TaskResult: failed (2), or its JSON name. */
const isFailed = (r: AdoTimelineRecord) => r.result === 2 || String(r.result ?? '').toLowerCase() === 'failed';

/** The record whose log explains the failure: the last failed task with a log, else any failed record, else the last log. */
export function pickAdoFailedLogRecord(records: AdoTimelineRecord[]): AdoTimelineRecord | undefined {
    const withLog = records.filter(r => r.log?.id != null);
    const byFinish = (a: AdoTimelineRecord, b: AdoTimelineRecord) =>
        (a.finishTime ? new Date(a.finishTime).getTime() : 0) - (b.finishTime ? new Date(b.finishTime).getTime() : 0);
    const failedTasks = withLog.filter(r => isFailed(r) && (r.type ?? '').toLowerCase() === 'task').sort(byFinish);
    if (failedTasks.length) return failedTasks.at(-1);
    const failed = withLog.filter(isFailed).sort(byFinish);
    if (failed.length) return failed.at(-1);
    return withLog.sort(byFinish).at(-1);
}

/** The HTTP status and message of a provider error, through AdoPullRequestError's cause. */
function adoErrorStatus(err: unknown): { status?: number; message: string } {
    const cause = (err as { cause?: unknown })?.cause ?? err;
    const status = (cause as { statusCode?: number })?.statusCode;
    const result = (cause as { result?: { message?: string } })?.result;
    const message = result?.message ?? (cause instanceof Error ? cause.message : String(cause));
    return { status, message };
}

/** The current user's ADO identity id, given up front or resolved on first use. */
export type AdoCurrentUserId = string | (() => Promise<string | undefined | null>);

/** Change entries per iteration-changes page (ADO's own maximum is 2000). */
const ITERATION_CHANGES_PAGE = 1000;
/** Stop paging past this many pages (100k files): a server that never ends the list. */
const MAX_CHANGE_PAGES = 100;
/** File reads in flight at once while building a PR diff. */
const DIFF_READ_CONCURRENCY = 8;
/** Attempts per ADO read before getDiff fails. */
const DIFF_READ_ATTEMPTS = 3;

/** Run `work`, retrying a failed attempt after a short backoff; the last failure is thrown. */
async function withRetry<T>(work: () => Promise<T>, attempts = DIFF_READ_ATTEMPTS, delayMs = 250): Promise<T> {
    for (let attempt = 1; ; attempt++) {
        try {
            return await work();
        } catch (err) {
            const status = (err as { statusCode?: unknown; status?: unknown } | null);
            const code = Number(status?.statusCode ?? status?.status);
            // Not found / forbidden won't change on a retry.
            if (attempt >= attempts || code === 401 || code === 403 || code === 404) throw err;
            await new Promise(resolve => setTimeout(resolve, delayMs * attempt));
        }
    }
}

/** `work` over `items` with at most `limit` in flight; results in input order, first failure rejects. */
async function mapLimit<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    let failed = false;
    const worker = async () => {
        while (!failed && next < items.length) {
            const index = next++;
            try {
                results[index] = await work(items[index]);
            } catch (err) {
                failed = true;
                throw err;
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

/**
 * ADO lists a rename twice: the rename itself (with `originalPath`) and a
 * delete of the old path flagged SourceRename. Keep only the rename.
 */
function dropRenameSources<E extends { changeType?: number; item?: { path?: string }; originalPath?: string }>(entries: E[]): E[] {
    const renamedFrom = new Set(entries
        .map(e => e.originalPath ?? (e.item as Record<string, unknown> | undefined)?.originalPath as string | undefined)
        .filter((p): p is string => !!p));
    return entries.filter(e => {
        const type = e.changeType ?? 0;
        const sourceOnly = (type & VersionControlChangeType.SourceRename) !== 0 && (type & VersionControlChangeType.Delete) !== 0;
        return !(sourceOnly && renamedFrom.has(e.item?.path ?? ''));
    });
}

export class AdoPullRequestsAdapter implements IPullRequestsService {
    private readonly prReads = new Map<number, { at: number; read: Promise<GitPullRequest> }>();
    private userId?: Promise<string | undefined>;

    constructor(
        private readonly service: AdoPullRequestsService,
        private readonly project?: string,
        private readonly repo?: string,
        private readonly currentUserId?: AdoCurrentUserId,
    ) {}

    /** Resolves the current user id once; a failed or empty lookup is retried next time. */
    private async getCurrentUserId(): Promise<string | undefined> {
        const source = this.currentUserId;
        if (typeof source !== 'function') return source;
        this.userId ??= source().then(id => id ?? undefined);
        const id = await this.userId.catch(() => undefined);
        if (!id) this.userId = undefined;
        return id;
    }

    /** One shared `getPullRequestById` per PR within {@link PR_READ_SHARE_MS}. */
    private readPullRequest(pullRequestId: number): Promise<GitPullRequest> {
        const now = Date.now();
        const shared = this.prReads.get(pullRequestId);
        if (shared && now - shared.at < PR_READ_SHARE_MS) return shared.read;
        const read = this.service.getPullRequestById(pullRequestId, this.project);
        this.prReads.set(pullRequestId, { at: now, read });
        read.catch(() => {
            if (this.prReads.get(pullRequestId)?.read === read) this.prReads.delete(pullRequestId);
        });
        return read;
    }

    /** The signed-in ADO identity, when it can be resolved. */
    async getViewer(): Promise<{ id?: string } | undefined> {
        const id = await this.getCurrentUserId();
        return id ? { id } : undefined;
    }

    /** Drop the shared read after a write so the next read sees it. */
    private forgetPullRequest(pullRequestId: number | string): void {
        this.prReads.delete(Number(pullRequestId));
    }

    async listPullRequests(repositoryId: string, criteria?: SearchCriteria): Promise<PullRequest[]> {
        const logger = getLogger();
        const effectiveRepo = this.repo ?? repositoryId;
        const adoCriteria: Record<string, unknown> = {};
        if (criteria?.sourceBranch) { adoCriteria['sourceRefName'] = `refs/heads/${criteria.sourceBranch}`; }
        if (criteria?.targetBranch) { adoCriteria['targetRefName'] = `refs/heads/${criteria.targetBranch}`; }

        // Status: default to Active when not specified
        const statusMap: Record<string, AdoPrStatus | undefined> = {
            'open': AdoPrStatus.Active,
            'merged': AdoPrStatus.Completed,
            'closed': AdoPrStatus.Abandoned,
            'all': AdoPrStatus.All,
        };
        const statusValue = criteria?.status ?? 'open';
        const mappedStatus = statusMap[statusValue];
        if (mappedStatus !== undefined) {
            adoCriteria['status'] = mappedStatus;
        } else {
            logger.info(LogCategory.ADO, `listPullRequests: criteria.status="${statusValue}" is not a recognized value — defaulting to active PRs only`);
            adoCriteria['status'] = AdoPrStatus.Active;
        }

        // Author: scope=all skips currentUserId default; scope=mine (or unset) uses it
        const scope = criteria?.scope ?? 'mine';
        const authorId = criteria?.authorId ?? (scope === 'mine' ? await this.getCurrentUserId() : undefined);
        if (authorId) { adoCriteria['creatorId'] = authorId; }

        logger.info(LogCategory.ADO, `listPullRequests: repo=${effectiveRepo} project=${this.project ?? '(default)'} adoCriteria=${JSON.stringify(adoCriteria)}`);

        const results = await this.service.listPullRequests(
            effectiveRepo,
            adoCriteria,
            this.project,
            criteria?.top,
            criteria?.skip,
        );
        logger.info(LogCategory.ADO, `listPullRequests: mapped ${results.length} PR(s) for repo=${effectiveRepo}`);
        return results.map(pr => mapAdoPullRequest(pr, repositoryId));
    }

    async getPullRequest(repositoryId: string, pullRequestId: number | string, options?: { freshRefs?: boolean }): Promise<PullRequest> {
        const logger = getLogger();
        logger.info(LogCategory.ADO, `getPullRequest: repo=${repositoryId} id=${pullRequestId} project=${this.project ?? '(default)'}`);
        const pr = await this.readPullRequest(Number(pullRequestId));
        logger.info(LogCategory.ADO, `getPullRequest: resolved PR #${pr.pullRequestId ?? '?'} status=${pr.status ?? '?'}`);
        const mapped = mapAdoPullRequest(pr, repositoryId);
        if (options?.freshRefs && (mapped.status === 'open' || mapped.status === 'draft')) {
            const effectiveRepo = this.repo ?? repositoryId;
            if (!pr.sourceRefName || !pr.targetRefName) throw new Error('PR source/target branch is unavailable');
            const headSha = await this.service.getRefTip(effectiveRepo, pr.sourceRefName, this.project);
            const baseSha = await this.service.getRefTip(effectiveRepo, pr.targetRefName, this.project);
            if (headSha !== mapped.headSha || baseSha !== mapped.baseSha) mapped.mergeability = { state: 'unknown' };
            mapped.headSha = headSha;
            mapped.baseSha = baseSha;
        }
        return mapped;
    }

    async createPullRequest(repositoryId: string, input: CreatePullRequestInput): Promise<PullRequest> {
        const logger = getLogger();
        const effectiveRepo = this.repo ?? repositoryId;
        logger.info(LogCategory.ADO, `createPullRequest: repo=${effectiveRepo} project=${this.project ?? '(default)'} "${input.sourceBranch}" -> "${input.targetBranch}" title="${input.title}"`);
        const pr = await this.service.createPullRequest(
            effectiveRepo,
            {
                title: input.title,
                description: input.description,
                sourceRefName: `refs/heads/${input.sourceBranch}`,
                targetRefName: `refs/heads/${input.targetBranch}`,
                reviewers: (input.reviewerIds ?? []).map(id => ({ id })),
                ...(input.isDraft ? { isDraft: true } : {}),
            },
            this.project,
        );
        logger.info(LogCategory.ADO, `createPullRequest: created PR #${pr.pullRequestId ?? '?'} in repo=${repositoryId}`);
        return mapAdoPullRequest(pr, repositoryId);
    }

    async updatePullRequest(
        repositoryId: string,
        pullRequestId: number | string,
        update: UpdatePullRequestInput,
    ): Promise<PullRequest> {
        const logger = getLogger();
        const effectiveRepo = this.repo ?? repositoryId;
        this.forgetPullRequest(pullRequestId);
        logger.info(LogCategory.ADO, `updatePullRequest: repo=${effectiveRepo} id=${pullRequestId} project=${this.project ?? '(default)'} fields=${Object.keys(update).filter(k => update[k as keyof UpdatePullRequestInput] !== undefined).join(',')}`);
        const adoUpdate: Record<string, unknown> = {};
        if (update.title !== undefined) { adoUpdate['title'] = update.title; }
        if (update.description !== undefined) { adoUpdate['description'] = update.description; }

        const pr = await this.service.updatePullRequest(
            effectiveRepo,
            Number(pullRequestId),
            adoUpdate,
            this.project,
        );
        logger.info(LogCategory.ADO, `updatePullRequest: updated PR #${pr.pullRequestId ?? '?'}`);
        return mapAdoPullRequest(pr, repositoryId);
    }

    async getThreads(repositoryId: string, pullRequestId: number | string): Promise<CommentThread[]> {
        const logger = getLogger();
        const effectiveRepo = this.repo ?? repositoryId;
        logger.info(LogCategory.ADO, `getThreads: repo=${effectiveRepo} id=${pullRequestId} project=${this.project ?? '(default)'}`);
        const threads = await this.service.getThreads(effectiveRepo, Number(pullRequestId), this.project);
        logger.info(LogCategory.ADO, `getThreads: returned ${threads.length} thread(s) for PR #${pullRequestId}`);
        return threads.map(mapAdoThread);
    }

    async createThread(
        repositoryId: string,
        pullRequestId: number | string,
        body: string,
    ): Promise<CommentThread> {
        const logger = getLogger();
        const effectiveRepo = this.repo ?? repositoryId;
        logger.info(LogCategory.ADO, `createThread: repo=${effectiveRepo} PR #${pullRequestId} project=${this.project ?? '(default)'}`);
        const thread = await this.service.createThread(
            effectiveRepo,
            Number(pullRequestId),
            { comments: [{ content: body, commentType: 1 }] },
            this.project,
        );
        logger.info(LogCategory.ADO, `createThread: created thread id=${thread.id ?? '?'} on PR #${pullRequestId}`);
        return mapAdoThread(thread);
    }

    async getReviewers(repositoryId: string, pullRequestId: number | string): Promise<Reviewer[]> {
        const logger = getLogger();
        const effectiveRepo = this.repo ?? repositoryId;
        logger.info(LogCategory.ADO, `getReviewers: repo=${effectiveRepo} PR #${pullRequestId} project=${this.project ?? '(default)'}`);
        // The PR payload already carries reviewers with votes; reuse the shared read.
        const fromPr = await this.readPullRequest(Number(pullRequestId)).then(pr => pr.reviewers, () => undefined);
        const reviewers = fromPr ?? await this.service.getReviewers(effectiveRepo, Number(pullRequestId), this.project);
        logger.info(LogCategory.ADO, `getReviewers: returned ${reviewers.length} reviewer(s) for PR #${pullRequestId}`);
        return reviewers.map(mapAdoReviewer);
    }

    async addReviewers(
        repositoryId: string,
        pullRequestId: number | string,
        reviewerIds: string[],
    ): Promise<Reviewer[]> {
        const logger = getLogger();
        const effectiveRepo = this.repo ?? repositoryId;
        this.forgetPullRequest(pullRequestId);
        logger.info(LogCategory.ADO, `addReviewers: repo=${effectiveRepo} PR #${pullRequestId} project=${this.project ?? '(default)'} ids=${reviewerIds.join(',')}`);
        const reviewers = await this.service.addReviewers(
            effectiveRepo,
            Number(pullRequestId),
            reviewerIds.map(id => ({ id })),
            this.project,
        );
        logger.info(LogCategory.ADO, `addReviewers: added ${reviewers.length} reviewer(s) to PR #${pullRequestId}`);
        return reviewers.map(mapAdoReviewer);
    }

    async getCommits(repositoryId: string, pullRequestId: number | string): Promise<PullRequestCommit[]> {
        const logger = getLogger();
        const effectiveRepo = this.repo ?? repositoryId;
        logger.info(
            LogCategory.ADO,
            `getCommits: repo=${effectiveRepo} PR #${pullRequestId} project=${this.project ?? '(default)'}`,
        );
        const commits = await this.service.getPullRequestCommits(
            effectiveRepo,
            Number(pullRequestId),
            this.project,
        );
        logger.info(
            LogCategory.ADO,
            `getCommits: returned ${commits.length} commit(s) for PR #${pullRequestId}`,
        );
        return commits.map(mapAdoCommit);
    }

    async getChecks(repositoryId: string, pullRequestId: number | string, expectedHeadSha?: string, signal?: AbortSignal): Promise<PullRequestCheck[]> {
        signal?.throwIfAborted();
        const logger = getLogger();
        const effectiveRepo = this.repo ?? repositoryId;
        logger.info(
            LogCategory.ADO,
            `getChecks: repo=${effectiveRepo} PR #${pullRequestId} project=${this.project ?? '(default)'}`,
        );

        const out: PullRequestCheck[] = [];
        const id = Number(pullRequestId);
        // Both status sources start at once: PR statuses, and (for the head
        // commit) either the pinned iteration or the shared PR read.
        const iterationsRead = expectedHeadSha
            ? this.service.getPullRequestIterations(effectiveRepo, id, this.project, true, signal)
            : undefined;
        const prStatusesRead = this.service.getPullRequestStatuses(effectiveRepo, id, this.project, !!expectedHeadSha, signal);
        // Keep a rejected read from going unhandled while the other is awaited.
        iterationsRead?.catch(() => undefined);
        prStatusesRead.catch(() => undefined);

        const iterations = iterationsRead ? await iterationsRead : undefined;
        const iteration = iterations?.at(-1);
        if (expectedHeadSha && iteration?.sourceRefCommit?.commitId !== expectedHeadSha) {
            throw new Error('PR head changed while reading checks; waiting for the current iteration');
        }

        // Unpinned reads take the head from the PR payload (shared with the
        // detail read); head-pinned reads use the iteration they just verified.
        const commitStatusesRead = (async () => {
            const headSha = expectedHeadSha
                ? iteration?.sourceRefCommit?.commitId
                : (await this.readPullRequest(id)).lastMergeSourceCommit?.commitId
                    ?? (await this.service.getPullRequestIterations(effectiveRepo, id, this.project, false, signal))
                        .at(-1)?.sourceRefCommit?.commitId;
            return headSha
                ? this.service.getCommitStatuses(effectiveRepo, headSha, this.project, !!expectedHeadSha, signal)
                : [];
        })();
        commitStatusesRead.catch(() => undefined);

        // Build validation policies (best-effort, unpinned reads only: an
        // evaluation is not tied to a head commit the monitor can verify).
        const policyChecksRead = expectedHeadSha ? undefined : (async () => {
            const pr = await this.readPullRequest(id);
            const projectId = pr.repository?.project?.id;
            if (!projectId) return [];
            const evaluations = await this.service.getPolicyEvaluations(projectId, id, this.project, signal);
            const projectWebUrl = adoProjectWebUrl(pr);
            return evaluations
                .map(e => mapAdoPolicyCheck(e as AdoPolicyEvaluation, projectWebUrl))
                .filter((c): c is PullRequestCheck => c !== null);
        })().catch(() => [] as PullRequestCheck[]);

        // Per-PR statuses (e.g. build/CI postings against the PR itself).
        for (const status of await prStatusesRead) {
            // Unqualified PR statuses can remain green across pushes. Only the
            // current iteration is evidence for an authoritative monitor read.
            if (expectedHeadSha && (!iteration?.id || status.iterationId !== iteration.id)) continue;
            out.push(mapAdoCheck(status, 'check', 'pr-status'));
        }

        // Head-pinned reads require both status sources; unpinned reads are best-effort.
        try {
            for (const status of await commitStatusesRead) {
                out.push(mapAdoCheck(status, 'status', 'commit-status'));
            }
        } catch (err) {
            signal?.throwIfAborted();
            if (expectedHeadSha) throw err;
            logger.warn(
                LogCategory.ADO,
                `getChecks: commit-status fetch failed for PR #${pullRequestId}: ${err instanceof Error ? err.message : String(err)}`,
            );
        }

        if (policyChecksRead) out.push(...await policyChecksRead);

        signal?.throwIfAborted();
        return dedupeChecks(out);
    }

    async getDiff(repositoryId: string, pullRequestId: number | string): Promise<string> {
        const logger = getLogger();
        const effectiveRepo = this.repo ?? repositoryId;
        const prId = Number(pullRequestId);
        logger.info(LogCategory.ADO, `getDiff: repo=${effectiveRepo} PR #${pullRequestId} project=${this.project ?? '(default)'}`);
        const native = loadNativeGit();
        try {
            // Step 1: get iterations, pick last one
            const iterations = await withRetry(() => this.service.getPullRequestIterations(effectiveRepo, prId, this.project, true));
            if (!iterations.length) throw new Error('the PR has no iterations');

            const lastIteration = iterations[iterations.length - 1];
            const headSha = lastIteration.sourceRefCommit?.commitId;
            const baseSha = lastIteration.commonRefCommit?.commitId;
            if (!headSha || !baseSha) throw new Error(`iteration ${lastIteration.id} has no ${headSha ? 'base' : 'head'} commit`);

            // Step 2: every changed file of that iteration, page by page
            const entries = dropRenameSources(await this.allIterationChanges(effectiveRepo, prId, lastIteration.id!));
            if (!entries.length) return '';

            // Step 3: fetch base+head content per file, a few at a time, retrying each read
            const read = (filePath: string, sha: string) =>
                withRetry(() => this.service.getFileContent(effectiveRepo, filePath, sha, this.project, true));
            const fileDiffs = await mapLimit(entries, DIFF_READ_CONCURRENCY, async (entry) => {
                const filePath = entry.item?.path ?? '';
                const originalPath = entry.originalPath ?? (entry.item as Record<string, unknown> | undefined)?.originalPath as string | undefined;
                const changeType = entry.changeType ?? 0;

                const isAdd    = (changeType & VersionControlChangeType.Add)    !== 0;
                const isDelete = (changeType & VersionControlChangeType.Delete) !== 0;

                const isBinary = entry.item?.contentMetadata?.isBinary;
                const baseContent = isAdd || isBinary ? '' : await read(originalPath ?? filePath, baseSha);
                const headContent = isDelete || isBinary ? '' : await read(filePath, headSha);

                return {
                    path: filePath, originalPath, before: baseContent, after: headContent,
                    beforeExists: !isAdd, afterExists: !isDelete, isBinary,
                };
            });

            return native.buildRemoteGitPatch(fileDiffs);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            logger.warn(LogCategory.ADO, `getDiff failed for PR #${pullRequestId}: ${message}`);
            throw Object.assign(new Error(`Could not load the changes of PR #${pullRequestId}: ${message}`), { cause: err });
        }
    }

    /** Every change entry of one iteration, following `nextSkip` across pages. */
    private async allIterationChanges(repositoryId: string, pullRequestId: number, iterationId: number) {
        const entries: NonNullable<Awaited<ReturnType<AdoPullRequestsService['getPullRequestIterationChanges']>>['changeEntries']> = [];
        let skip = 0;
        for (let page = 0; page < MAX_CHANGE_PAGES; page++) {
            const changes = await withRetry(() => this.service.getPullRequestIterationChanges(
                repositoryId, pullRequestId, iterationId, this.project, ITERATION_CHANGES_PAGE, skip));
            const pageEntries = changes.changeEntries ?? [];
            entries.push(...pageEntries);
            const next = changes.nextSkip ?? 0;
            if (!next || next <= skip || pageEntries.length === 0) return entries;
            skip = next;
        }
        throw new Error(`more than ${MAX_CHANGE_PAGES * ITERATION_CHANGES_PAGE} changed files`);
    }

    async getFileBytes(repositoryId: string, filePath: string, commitSha: string): Promise<Uint8Array> {
        return this.service.getFileBytes(this.repo ?? repositoryId, `/${filePath.replace(/^\/+/, '')}`, commitSha, this.project);
    }

    async setAutoMerge(
        repositoryId: string,
        pullRequestId: number | string,
        enabled: boolean,
        opts?: { mergeMethod?: string },
    ): Promise<void> {
        const logger = getLogger();
        const effectiveRepo = this.repo ?? repositoryId;
        logger.info(LogCategory.ADO, `setAutoMerge: repo=${effectiveRepo} id=${pullRequestId} enabled=${enabled}`);
        const currentUserId = enabled ? await this.getCurrentUserId() : undefined;
        // GitPullRequestMergeStrategy: 1 noFastForward (merge), 2 squash, 3 rebase.
        const mergeStrategy = { merge: 1, squash: 2, rebase: 3 }[opts?.mergeMethod?.toLowerCase() ?? ''];
        const update: Record<string, unknown> = enabled
            ? {
                autoCompleteSetBy: currentUserId ? { id: currentUserId } : undefined,
                ...(mergeStrategy ? { completionOptions: { mergeStrategy } } : {}),
            }
            : { autoCompleteSetBy: null };
        this.forgetPullRequest(pullRequestId);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await this.service.updatePullRequest(effectiveRepo, Number(pullRequestId), update as any, this.project);
    }

    async submitReview(repositoryId: string, pullRequestId: number | string, input: SubmitReviewInput): Promise<SubmittedReview> {
        const effectiveRepo = this.repo ?? repositoryId;
        const id = Number(pullRequestId);
        const vote = REVIEW_VOTE[input.event];
        // Resolve the voter first so a missing identity fails before anything is posted.
        const userId = vote !== undefined ? await this.getCurrentUserId() : undefined;
        if (vote !== undefined && !userId) {
            throw new Error('Could not resolve the signed-in Azure DevOps user to cast the vote');
        }
        getLogger().info(LogCategory.ADO, `submitReview: repo=${effectiveRepo} PR #${id} event=${input.event} comments=${input.comments?.length ?? 0}`);
        for (const comment of input.comments ?? []) {
            await this.service.createThread(effectiveRepo, id, adoNewThread(comment.body, comment), this.project);
        }
        if (input.body?.trim()) {
            await this.service.createThread(effectiveRepo, id, adoNewThread(input.body), this.project);
        }
        if (vote !== undefined && userId) {
            await this.service.setReviewerVote(effectiveRepo, id, userId, vote, this.project);
        }
        this.forgetPullRequest(pullRequestId);
        return { id: '' };
    }

    async createReviewThread(repositoryId: string, pullRequestId: number | string, input: CreateReviewThreadInput): Promise<CommentThread> {
        const effectiveRepo = this.repo ?? repositoryId;
        const thread = await this.service.createThread(effectiveRepo, Number(pullRequestId), adoNewThread(input.body, input.position), this.project);
        return mapAdoThread(thread);
    }

    async replyToThread(repositoryId: string, pullRequestId: number | string, threadId: string, body: string): Promise<Comment> {
        const effectiveRepo = this.repo ?? repositoryId;
        const comment = await this.service.createComment(
            effectiveRepo, Number(pullRequestId), Number(threadId),
            { content: body, parentCommentId: 1, commentType: 1 } as never,
            this.project,
        );
        return mapAdoComment(comment as Parameters<typeof mapAdoComment>[0]);
    }

    async setThreadResolved(repositoryId: string, pullRequestId: number | string, threadId: string, resolved: boolean): Promise<void> {
        await this.setThreadStatus(repositoryId, pullRequestId, threadId, resolved ? 'resolved' : 'active');
    }

    async setThreadStatus(repositoryId: string, pullRequestId: number | string, threadId: string, status: CommentThreadStatus): Promise<void> {
        const effectiveRepo = this.repo ?? repositoryId;
        await this.service.updateThread(
            effectiveRepo, Number(pullRequestId), Number(threadId),
            { status: ADO_THREAD_STATUS[status] } as GitPullRequestCommentThread,
            this.project,
        );
    }

    async setReviewerRequired(repositoryId: string, pullRequestId: number | string, reviewerId: string, required: boolean): Promise<Reviewer> {
        const effectiveRepo = this.repo ?? repositoryId;
        const id = Number(pullRequestId);
        const current = await this.service.getReviewers(effectiveRepo, id, this.project);
        const existing = current.find(r => r.id === reviewerId);
        if (!existing) {
            throw Object.assign(new Error(`Reviewer ${reviewerId} is not on pull request ${id}`), { status: 404 });
        }
        getLogger().info(LogCategory.ADO, `setReviewerRequired: repo=${effectiveRepo} PR #${id} reviewer=${reviewerId} required=${required}`);
        const updated = await this.service.setReviewerRequired(effectiveRepo, id, reviewerId, required, existing.vote ?? 0, this.project);
        this.forgetPullRequest(pullRequestId);
        return mapAdoReviewer({ ...existing, ...updated, isRequired: updated.isRequired ?? required });
    }

    async getCheckLog(_repositoryId: string, _pullRequestId: number | string, check: PullRequestCheck, tailLines: number): Promise<CheckLog> {
        const raw = check.raw as { targetUrl?: string } | undefined;
        const buildId = adoBuildIdFromUrl(check.detailsUrl) ?? adoBuildIdFromUrl(raw?.targetUrl);
        if (buildId === undefined) {
            throw new PullRequestPreconditionError('This check has no Azure Pipelines log');
        }
        const timeline = await this.service.getBuildTimeline(buildId, this.project);
        const record = pickAdoFailedLogRecord((timeline?.records ?? []) as AdoTimelineRecord[]);
        if (!record?.log?.id) {
            throw new PullRequestPreconditionError(`Build ${buildId} has no logs yet`);
        }
        const all = (await this.service.getBuildLogLines(buildId, record.log.id, this.project))
            .map(line => line.replace(LOG_TIMESTAMP, '').replace(/\r?\n$/, ''));
        const tail = Math.max(1, tailLines);
        return {
            lines: all.slice(-tail),
            totalLines: all.length,
            ...(record.name ? { step: record.name } : {}),
            ...(check.detailsUrl ? { url: check.detailsUrl } : {}),
        };
    }

    async mergePullRequest(repositoryId: string, pullRequestId: number | string, input: MergePullRequestInput): Promise<MergePullRequestResult> {
        const effectiveRepo = this.repo ?? repositoryId;
        const id = Number(pullRequestId);
        this.forgetPullRequest(pullRequestId);
        const pr = await this.service.getPullRequestById(id, this.project);
        if (pr.status !== AdoPrStatus.Active) {
            throw new PullRequestPreconditionError('Pull request is not active');
        }
        if (pr.isDraft) {
            throw new PullRequestPreconditionError('Pull request is a draft; publish it before completing');
        }
        if (pr.mergeStatus === PullRequestAsyncStatus.Conflicts) {
            throw new PullRequestPreconditionError('Pull request has merge conflicts');
        }
        if (pr.mergeStatus === PullRequestAsyncStatus.RejectedByPolicy) {
            throw new PullRequestPreconditionError('Pull request is rejected by a branch policy');
        }
        if (pr.mergeStatus === PullRequestAsyncStatus.Failure) {
            throw new PullRequestPreconditionError('The merge preview failed');
        }
        const head = pr.lastMergeSourceCommit?.commitId;
        if (input.expectedHeadSha && head && head !== input.expectedHeadSha) {
            throw new PullRequestPreconditionError('Pull request head changed; reload and try again');
        }
        const mergeStrategy = ({ merge: 1, squash: 2, rebase: 3 } as Record<string, number>)[input.mergeMethod?.toLowerCase() ?? ''];
        const mergeCommitMessage = input.commitTitle
            ? (input.commitMessage ? `${input.commitTitle}\n\n${input.commitMessage}` : input.commitTitle)
            : input.commitMessage;
        const update = {
            status: AdoPrStatus.Completed,
            lastMergeSourceCommit: { commitId: head },
            completionOptions: {
                ...(mergeStrategy ? { mergeStrategy } : {}),
                ...(input.deleteSourceBranch !== undefined ? { deleteSourceBranch: input.deleteSourceBranch } : {}),
                ...(mergeCommitMessage ? { mergeCommitMessage } : {}),
            },
        };
        getLogger().info(LogCategory.ADO, `mergePullRequest: repo=${effectiveRepo} PR #${id} strategy=${mergeStrategy ?? 'default'}`);
        let result: GitPullRequest;
        try {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            result = await this.service.updatePullRequest(effectiveRepo, id, update as any, this.project);
        } catch (err) {
            const { status, message } = adoErrorStatus(err);
            if (status === 400 || status === 409) throw new PullRequestPreconditionError(message);
            throw err;
        } finally {
            this.forgetPullRequest(pullRequestId);
        }
        return {
            merged: result.status === AdoPrStatus.Completed,
            ...(result.lastMergeCommit?.commitId ? { mergeCommitSha: result.lastMergeCommit.commitId } : {}),
        };
    }
}
