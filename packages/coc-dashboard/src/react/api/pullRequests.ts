/**
 * Everything the pull request views read and write over `PullRequestService` (lists, details, diffs, file sides,
 * checks, reviewers, threads, commits, auto-merge, chat bindings, review progress, recently opened), aimed at the
 * same server (and through the same fetch) as the clone-aware `CocClient` the caller already holds.
 *
 * `prReads(client)` keeps the old `client.pullRequests.*ForOrigin` signatures (the origin argument is ignored: the
 * server resolves it from the repo) and answers in their REST shapes, so the views keep their rendering and tests
 * keep faking `client.pullRequests` (test/shims/pull-requests.ts).
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { create } from '@bufbuild/protobuf';
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import {
    AutoMergeState,
    CheckState,
    Mergeability,
    PullRequestAccessErrorSchema,
    PullRequestFilter,
    PullRequestSchema,
    PullRequestService,
    PullRequestState,
    RecentPullRequestSchema,
    ReviewProgressSchema,
    ReviewVote,
    type Check,
    type Person,
    type PullRequest,
    type PullRequestCommit,
    type PullRequestFileSide,
    type RecentPullRequest,
    type Reviewer,
    type ReviewProgress,
    type ReviewThread,
} from '@plusplusoneplusplus/coc-api';
import { CocApiError, type CocClient } from './coc-client';
import { type GitFileDiffContentResponse, type PullRequestChatBindingListResponse, type PullRequestCheck, type PullRequestCheckStatus, type PullRequestReviewProgressRecord, type RecentOpenedPullRequestEntry, type RecentOpenedPullRequestsResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { createRpcClient } from './rpc';

export interface PrReadOptions {
    workspaceId: string;
    repoId?: string;
    force?: boolean;
    signal?: AbortSignal;
}

export interface PrListOptions extends PrReadOptions {
    /** open (default), merged, closed or all. */
    status?: string;
    /** mine (default) or all. */
    scope?: string;
    top?: number;
    skip?: number;
    /** Matches titles. */
    search?: string;
}

export interface PrIdentity { id: string; displayName: string; login?: string; avatarUrl?: string }

const VOTES: Record<ReviewVote, string> = {
    [ReviewVote.UNSPECIFIED]: 'no-vote',
    [ReviewVote.NONE]: 'no-vote',
    [ReviewVote.APPROVED]: 'approved',
    [ReviewVote.APPROVED_WITH_SUGGESTIONS]: 'approved-with-suggestions',
    [ReviewVote.WAITING_FOR_AUTHOR]: 'waiting-for-author',
    [ReviewVote.REJECTED]: 'rejected',
};

const CHECK_STATUS: Record<CheckState, PullRequestCheckStatus> = {
    [CheckState.UNSPECIFIED]: 'unknown',
    [CheckState.PENDING]: 'pending',
    [CheckState.RUNNING]: 'running',
    [CheckState.SUCCESS]: 'success',
    [CheckState.FAILURE]: 'failure',
    [CheckState.CANCELLED]: 'cancelled',
    [CheckState.SKIPPED]: 'skipped',
    [CheckState.WARNING]: 'warning',
};

function targetOf(client: CocClient): { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> } {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch };
}

const iso = (t: Timestamp | undefined): string | undefined => (t ? timestampDate(t).toISOString() : undefined);

export function toIdentity(p: Person | undefined): PrIdentity {
    return {
        id: p?.id ?? '',
        displayName: p?.name || p?.login || '',
        ...(p?.login ? { login: p.login } : {}),
        ...(p?.avatarUrl ? { avatarUrl: p.avatarUrl } : {}),
    };
}

export function toReviewerJson(r: Reviewer) {
    return { identity: toIdentity(r.person), vote: VOTES[r.vote] ?? 'no-vote', isRequired: r.required };
}

export function toCheckJson(c: Check): PullRequestCheck {
    const startedAt = iso(c.startedAt);
    const completedAt = iso(c.completedAt);
    return {
        id: c.id,
        name: c.name,
        ...(c.group ? { group: c.group } : {}),
        status: CHECK_STATUS[c.state] ?? 'unknown',
        source: c.source === 'status' ? 'status' : 'check',
        ...(c.description ? { description: c.description } : {}),
        ...(c.url ? { detailsUrl: c.url } : {}),
        ...(startedAt ? { startedAt } : {}),
        ...(completedAt ? { completedAt } : {}),
        ...(startedAt && completedAt ? { durationMs: Date.parse(completedAt) - Date.parse(startedAt) } : {}),
    };
}

export function toCommitJson(c: PullRequestCommit) {
    return {
        id: c.sha,
        shortId: c.shortSha || c.sha.slice(0, 7),
        message: c.message || c.subject,
        subject: c.subject,
        author: toIdentity(c.author),
        authoredAt: iso(c.authoredAt) ?? '',
        ...(c.url ? { url: c.url } : {}),
    };
}

export function toThreadJson(t: ReviewThread) {
    return {
        id: t.id,
        status: t.status || (t.resolved ? 'resolved' : 'active'),
        createdAt: iso(t.createdAt) ?? iso(t.comments[0]?.createdAt) ?? '',
        comments: t.comments.map(c => ({
            id: c.id,
            author: toIdentity(c.author),
            body: c.body,
            createdAt: iso(c.createdAt) ?? '',
            ...(c.url ? { url: c.url } : {}),
        })),
        ...(t.path
            ? {
                threadContext: {
                    filePath: t.path,
                    ...(t.startLine ? { line: t.endLine || t.startLine, startLine: t.startLine, endLine: t.endLine || t.startLine } : {}),
                    side: t.onOldSide ? 'left' : 'right',
                },
            }
            : {}),
    };
}

const STATUS: Record<PullRequestState, string> = {
    [PullRequestState.UNSPECIFIED]: 'open',
    [PullRequestState.OPEN]: 'open',
    [PullRequestState.DRAFT]: 'draft',
    [PullRequestState.MERGED]: 'merged',
    [PullRequestState.CLOSED]: 'closed',
};

const MERGEABILITY: Record<Mergeability, string> = {
    [Mergeability.UNSPECIFIED]: 'unknown',
    [Mergeability.MERGEABLE]: 'mergeable',
    [Mergeability.CONFLICTING]: 'conflicting',
    [Mergeability.BLOCKED]: 'blocked',
};

const AUTO_MERGE: Record<AutoMergeState, string> = {
    [AutoMergeState.UNSPECIFIED]: 'not-enabled',
    [AutoMergeState.OFF]: 'not-enabled',
    [AutoMergeState.ARMED]: 'armed',
    [AutoMergeState.QUEUED]: 'queued',
    [AutoMergeState.BLOCKED]: 'blocked',
};

const FILTERS: Record<string, PullRequestFilter> = {
    open: PullRequestFilter.OPEN, merged: PullRequestFilter.MERGED, closed: PullRequestFilter.CLOSED, all: PullRequestFilter.ALL,
};

/** A PullRequest message in the provider JSON shape the pull request views render. */
export function toPullRequestJson(pr: PullRequest, detail = false): Record<string, unknown> {
    const mergedAt = iso(pr.mergedAt);
    const closedAt = iso(pr.closedAt);
    return {
        id: pr.providerId || String(pr.number),
        number: pr.number,
        title: pr.title,
        description: pr.description,
        author: toIdentity(pr.author),
        sourceBranch: pr.sourceBranch,
        targetBranch: pr.targetBranch,
        status: STATUS[pr.state] ?? 'open',
        isDraft: pr.state === PullRequestState.DRAFT,
        createdAt: iso(pr.createdAt) ?? '',
        updatedAt: iso(pr.updatedAt) ?? '',
        ...(mergedAt ? { mergedAt } : {}),
        ...(closedAt ? { closedAt } : {}),
        url: pr.url,
        repositoryId: pr.repoId,
        reviewers: pr.reviewers.map(toReviewerJson),
        labels: pr.labels,
        ...(pr.headSha ? { headSha: pr.headSha } : {}),
        ...(pr.baseSha ? { baseSha: pr.baseSha } : {}),
        ...(pr.diffStats ? { diffStats: { additions: pr.diffStats.additions, deletions: pr.diffStats.deletions, changedFiles: pr.diffStats.changedFiles } } : {}),
        ...(detail ? {
            mergeability: { state: MERGEABILITY[pr.mergeability] ?? 'unknown' },
            autoMerge: {
                enabled: pr.autoMerge !== undefined && pr.autoMerge.state !== AutoMergeState.OFF && pr.autoMerge.state !== AutoMergeState.UNSPECIFIED,
                state: AUTO_MERGE[pr.autoMerge?.state ?? AutoMergeState.UNSPECIFIED] ?? 'not-enabled',
                ...(pr.autoMerge?.mergeMethod ? { mergeMethod: pr.autoMerge.mergeMethod } : {}),
                ...(pr.autoMerge?.blockedReason ? { blockedReason: pr.autoMerge.blockedReason } : {}),
            },
        } : {}),
    };
}

function toSideJson(side: PullRequestFileSide | undefined) {
    return { ref: side?.ref ?? '', content: side?.content ?? '', exists: side?.exists ?? false };
}

function toRecentJson(r: RecentPullRequest): RecentOpenedPullRequestEntry {
    return {
        workspaceId: r.repoId,
        repoId: r.repoId,
        number: r.number,
        title: r.title,
        ...(r.url ? { webUrl: r.url } : {}),
        openedAt: iso(r.openedAt) ?? '',
    };
}

/** The server always sends `progress`; an empty one stands in if it doesn't. */
function progressOrEmpty(p: ReviewProgress | undefined, headSha: string): ReviewProgress {
    return p ?? create(ReviewProgressSchema, { headSha });
}

function toProgressJson(p: ReviewProgress): PullRequestReviewProgressRecord {
    return {
        repoId: p.repoId,
        prId: String(p.number),
        headSha: p.headSha,
        reviewedFiles: p.reviewedFiles,
        visitedFiles: p.visitedFiles,
        lastSelectedFile: p.lastSelectedFile || null,
        updatedAt: iso(p.updatedAt) ?? '',
    };
}

const HTTP_STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400, [Code.Unauthenticated]: 401, [Code.PermissionDenied]: 403, [Code.NotFound]: 404,
    [Code.FailedPrecondition]: 409, [Code.Unimplemented]: 501, [Code.Unavailable]: 503,
};

/**
 * A Connect error as the CocApiError the views already handle: HTTP status,
 * and for missing provider credentials the old `{ error: 'unconfigured', ... }` body.
 */
export function toPrApiError(error: unknown): unknown {
    if (!(error instanceof ConnectError)) {return error;}
    if (error.code === Code.Canceled) {return new DOMException(error.rawMessage || 'Aborted', 'AbortError');}
    const message = error.rawMessage || error.message;
    const access = error.findDetails(PullRequestAccessErrorSchema)[0];
    const body = access
        ? {
            error: access.reason,
            ...(access.detected ? { detected: access.detected } : {}),
            ...(access.remoteUrl ? { remoteUrl: access.remoteUrl } : {}),
            ...(access.host ? { host: access.host } : {}),
            ...(access.login ? { login: access.login } : {}),
            message,
        }
        : { error: message };
    return new CocApiError({ message, status: HTTP_STATUS[error.code] ?? 500, statusText: Code[error.code] ?? '', url: '', body, code: access?.reason });
}

export function prReads(client: CocClient) {
    const rpc = createRpcClient(PullRequestService, targetOf(client));
    const call = async <T>(run: () => Promise<T>): Promise<T> => {
        try {
            return await run();
        } catch (error) {
            throw toPrApiError(error);
        }
    };
    const key = (prId: string, o: PrReadOptions) => ({ repoId: o.repoId || o.workspaceId, number: Number(prId) });
    const opts = (o: { signal?: AbortSignal }) => (o.signal ? { signal: o.signal } : undefined);
    const repoOf = (o: { workspaceId: string; repoId?: string }) => o.repoId || o.workspaceId;

    return {
        getThreadsForOrigin: async (_originId: string, prId: string, o: PrReadOptions) =>
            ({ threads: (await call(() => rpc.listReviewThreads(key(prId, o), opts(o)))).threads.map(toThreadJson) }),
        getReviewersForOrigin: async (_originId: string, prId: string, o: PrReadOptions) =>
            ({ reviewers: (await call(() => rpc.listReviewers({ ...key(prId, o), refresh: o.force === true }, opts(o)))).reviewers.map(toReviewerJson) }),
        getCommitsForOrigin: async (_originId: string, prId: string, o: PrReadOptions) =>
            ({ commits: (await call(() => rpc.listPullRequestCommits(key(prId, o), opts(o)))).commits.map(toCommitJson) }),
        getChecksForOrigin: async (_originId: string, prId: string, o: PrReadOptions) =>
            ({ checks: (await call(() => rpc.listPullRequestChecks({ ...key(prId, o), refresh: o.force === true }, opts(o)))).checks.map(toCheckJson) }),
        async setAutoMergeForOrigin(_originId: string, prId: string, enabled: boolean, o: PrReadOptions & { mergeMethod?: string }) {
            await call(() => rpc.setAutoMerge({ ...key(prId, o), enabled, mergeMethod: o.mergeMethod ?? '' }, opts(o)));
            return { enabled };
        },
        /** Merges the pull request; refused with the provider's reason when it can't be merged. */
        async mergeForOrigin(_originId: string, prId: string, o: PrReadOptions & { mergeMethod: string; expectedHeadSha?: string; deleteSourceBranch?: boolean }) {
            const r = await call(() => rpc.mergePullRequest({
                ...key(prId, o),
                mergeMethod: o.mergeMethod,
                expectedHeadSha: o.expectedHeadSha ?? '',
                deleteSourceBranch: o.deleteSourceBranch === true,
            }, opts(o)));
            return { merged: r.state === PullRequestState.MERGED, ...(r.mergeCommitSha ? { mergeCommitSha: r.mergeCommitSha } : {}) };
        },

        /** One page of a repo's pull requests, newest first, in the provider JSON shape. */
        async listForOrigin(_originId: string, o: PrListOptions, init?: { signal?: AbortSignal }) {
            const top = o.top ?? 25;
            const response = await call(() => rpc.listPullRequests({
                repoId: repoOf(o),
                filter: FILTERS[o.status ?? 'open'] ?? PullRequestFilter.OPEN,
                mine: (o.scope ?? 'mine') !== 'all',
                query: o.search ?? '',
                pageSize: top,
                pageToken: o.skip ? String(o.skip) : '',
                refresh: o.force === true,
            }, opts(init ?? o)));
            const pullRequests = response.pullRequests.map(pr => toPullRequestJson(pr));
            return {
                pullRequests,
                total: pullRequests.length,
                ...(response.fetchedAt ? { fetchedAt: timestampDate(response.fetchedAt).getTime() } : {}),
            };
        },
        /** One pull request with its detail fields, in the provider JSON shape. */
        getForOrigin: async (_originId: string, prId: string, o: PrReadOptions) =>
            toPullRequestJson((await call(() => rpc.getPullRequest({ ...key(prId, o), refresh: o.force === true }, opts(o)))).pullRequest ?? create(PullRequestSchema), true),
        /** The whole pull request's unified diff. */
        getDiffForOrigin: async (_originId: string, prId: string, o: PrReadOptions) =>
            (await call(() => rpc.getPullRequestDiff(key(prId, o), opts(o)))).diff,
        /** One file's diff; `fullContext` reads the whole file as context from the local clone. */
        async getFileDiffForOrigin(_originId: string, prId: string, filePath: string, o: PrReadOptions & { fullContext?: boolean }) {
            const r = await call(() => rpc.getPullRequestDiff({ ...key(prId, o), path: filePath, fullContext: o.fullContext === true }, opts(o)));
            return { diff: r.diff, ...(r.fullContextUnavailable ? { fullContextUnavailable: true } : {}) };
        },
        /** Both full texts of one file of the pull request. */
        async getFileDiffContentForOrigin(_originId: string, prId: string, filePath: string, o: PrReadOptions): Promise<GitFileDiffContentResponse> {
            const sides = (await call(() => rpc.getPullRequestDiff({ ...key(prId, o), path: filePath, sides: true }, opts(o)))).sides;
            return {
                path: sides?.path ?? filePath,
                fileName: sides?.fileName ?? filePath.split('/').pop() ?? filePath,
                language: sides?.language ?? '',
                base: toSideJson(sides?.base),
                head: toSideJson(sides?.head),
                binary: sides?.binary ?? false,
                tooLarge: sides?.tooLarge ?? false,
            };
        },

        /** Which chat each pull request is bound to, keyed by number; `taskId` keeps one chat's. */
        async listChatBindingsForOrigin(_originId: string, o: { workspaceId: string; repoId?: string; taskId?: string; signal?: AbortSignal }): Promise<PullRequestChatBindingListResponse> {
            const { chats } = await call(() => rpc.listPullRequestChats({ repoId: repoOf(o), chatId: o.taskId ?? '' }, opts(o)));
            return { bindings: Object.fromEntries(chats.map(c => [String(c.number), { taskId: c.chatId, createdAt: iso(c.createdAt) ?? '' }])) };
        },
        /** The chat bound to one pull request; rejects with status 404 when there is none. */
        async getChatBindingForOrigin(_originId: string, prId: string, o: { workspaceId: string; repoId?: string }) {
            const { chats } = await call(() => rpc.listPullRequestChats({ repoId: repoOf(o), number: Number(prId) }));
            if (!chats[0]) {throw new CocApiError({ message: 'Binding not found', status: 404, statusText: 'Not Found', url: '' });}
            return { prId, taskId: chats[0].chatId };
        },
        async createChatBindingForOrigin(_originId: string, prId: string, taskId: string, o: { workspaceId: string; repoId?: string }) {
            await call(() => rpc.updatePullRequestChat({ repoId: repoOf(o), number: Number(prId), chatId: taskId }));
            return { prId, taskId };
        },
        async deleteChatBindingForOrigin(_originId: string, prId: string, o: { workspaceId: string; repoId?: string }): Promise<void> {
            await call(() => rpc.updatePullRequestChat({ repoId: repoOf(o), number: Number(prId), chatId: '' }));
        },
        /** Unbind the pull request's chat and archive it, to start over. */
        async startFreshChatForOrigin(_originId: string, prId: string, workspaceId: string) {
            const r = await call(() => rpc.updatePullRequestChat({ repoId: workspaceId, number: Number(prId), archiveBoundChat: true }));
            return { prId, archivedTaskId: r.archivedChatId || null };
        },

        async getReviewProgressForOrigin(_originId: string, prId: string, headSha: string, o: { workspaceId: string; repoId?: string; signal?: AbortSignal }) {
            return toProgressJson(progressOrEmpty((await call(() => rpc.getReviewProgress({ repoId: repoOf(o), number: Number(prId), headSha }, opts(o)))).progress, headSha));
        },
        async saveReviewProgressForOrigin(
            _originId: string,
            prId: string,
            body: { headSha: string; reviewedFiles?: string[]; visitedFiles?: string[]; lastSelectedFile?: string | null },
            o: { workspaceId: string; repoId?: string; signal?: AbortSignal },
        ) {
            const progress = create(ReviewProgressSchema, {
                repoId: repoOf(o), number: Number(prId), headSha: body.headSha,
                reviewedFiles: body.reviewedFiles ?? [], visitedFiles: body.visitedFiles ?? [], lastSelectedFile: body.lastSelectedFile ?? '',
            });
            return toProgressJson(progressOrEmpty((await call(() => rpc.updateReviewProgress({ progress }, opts(o)))).progress, progress.headSha));
        },

        async listRecentOpenedForOrigin(_originId: string, o: { workspaceId: string; repoId?: string; signal?: AbortSignal }): Promise<RecentOpenedPullRequestsResponse> {
            const r = await call(() => rpc.listRecentPullRequests({ repoId: repoOf(o) }, opts(o)));
            return { entries: r.pullRequests.map(toRecentJson) };
        },
        async recordRecentOpenedForOrigin(
            _originId: string,
            entry: { number: number; title: string; webUrl?: string },
            o: { workspaceId: string; repoId?: string },
        ): Promise<RecentOpenedPullRequestsResponse> {
            const add = create(RecentPullRequestSchema, { number: entry.number, title: entry.title, url: entry.webUrl ?? '' });
            const r = await call(() => rpc.updateRecentPullRequests({ repoId: repoOf(o), change: { case: 'add', value: add } }));
            return { entries: r.pullRequests.map(toRecentJson) };
        },
        async removeRecentOpenedForOrigin(_originId: string, prNumber: number, o: { workspaceId: string; repoId?: string }): Promise<RecentOpenedPullRequestsResponse> {
            const r = await call(() => rpc.updateRecentPullRequests({ repoId: repoOf(o), change: { case: 'remove', value: prNumber } }));
            return { entries: r.pullRequests.map(toRecentJson) };
        },
    };
}
