import type { Page, Route } from '@playwright/test';
import { create, toBinary } from '@bufbuild/protobuf';
import { PullRequestAccessErrorSchema } from '@plusplusoneplusplus/coc-api';
import type {
    CommentThread,
    PullRequest,
    PullRequestCheck,
    PullRequestCommit,
    Reviewer,
} from '../../../../coc-dashboard/src/react/features/pull-requests/pr-utils';
import {
    MOCK_PR_CHECKS,
    MOCK_PR_COMMITS,
    MOCK_PR_LIST,
    MOCK_PR_OPEN,
    MOCK_PR_THREADS,
} from './pr-fixtures.js';

export interface PrMockOptions {
    pullRequests?: PullRequest[];
    prDetail?: PullRequest;
    threads?: CommentThread[];
    reviewers?: Reviewer[];
    /** Whole diff answered by PullRequestService.GetPullRequestDiff. Defaults to empty. */
    diff?: string;
    /** Commits answered by PullRequestService.ListPullRequestCommits. Defaults to `MOCK_PR_COMMITS`. */
    commits?: PullRequestCommit[];
    /** Checks answered by PullRequestService.ListPullRequestChecks. Defaults to `MOCK_PR_CHECKS`. */
    checks?: PullRequestCheck[];
    unconfigured?: boolean;
    detectedProvider?: 'github' | 'ado' | null;
    remoteUrl?: string;
}

export async function setupPrRoutes(
    page: Page,
    serverUrl: string,
    repoId: string,
    options: PrMockOptions = {},
): Promise<() => Promise<void>> {
    const {
        pullRequests = MOCK_PR_LIST,
        prDetail = MOCK_PR_OPEN,
        threads = MOCK_PR_THREADS,
        reviewers = [],
        diff = '',
        commits = MOCK_PR_COMMITS,
        checks = MOCK_PR_CHECKS,
        unconfigured = false,
        detectedProvider = null,
        remoteUrl = '',
    } = options;

    // Every pull request read is a PullRequestService RPC.
    const rpcPattern = (method: string) => `${serverUrl}/rpc/coc.v1.PullRequestService/${method}`;
    const methods = [
        'ListReviewThreads', 'ListReviewers', 'ListPullRequestCommits', 'ListPullRequestChecks',
        'ListPullRequests', 'GetPullRequest', 'GetPullRequestDiff',
    ];
    const rpcPatterns = methods.map(rpcPattern);

    const fulfillRpc = (route: Route, body: unknown) => unconfigured
        ? route.fulfill({ status: 401, json: unconfiguredError(detectedProvider, remoteUrl) })
        : route.fulfill({ status: 200, json: body });
    await page.route(rpcPattern('ListReviewThreads'), route => fulfillRpc(route, { threads: threads.map(toRpcThread) }));
    await page.route(rpcPattern('ListReviewers'), route => fulfillRpc(route, { reviewers: reviewers.map(toRpcReviewer) }));
    await page.route(rpcPattern('ListPullRequestCommits'), route => fulfillRpc(route, { commits: commits.map(toRpcCommit) }));
    await page.route(rpcPattern('ListPullRequestChecks'), route => fulfillRpc(route, { checks: checks.map(toRpcCheck) }));
    await page.route(rpcPattern('GetPullRequestDiff'), route => fulfillRpc(route, { diff }));
    await page.route(rpcPattern('GetPullRequest'), route => fulfillRpc(route, { pullRequest: toRpcPullRequest(prDetail, repoId) }));

    // List: the filter narrows server-side; open (and all) answer every provided PR
    // to match initial-load test expectations.
    await page.route(rpcPattern('ListPullRequests'), (route) => {
        const req = (route.request().postDataJSON() ?? {}) as { filter?: string; pageSize?: number; pageToken?: string };
        const status = (req.filter ?? 'PULL_REQUEST_FILTER_OPEN').replace('PULL_REQUEST_FILTER_', '').toLowerCase();
        const filtered = status === 'open' || status === 'all' || status === 'unspecified'
            ? pullRequests
            : pullRequests.filter(pr => pr.status === status);
        const skip = Number(req.pageToken || '0') || 0;
        const size = req.pageSize && req.pageSize > 0 ? req.pageSize : 25;
        const page = filtered.slice(skip, skip + size);
        return fulfillRpc(route, {
            pullRequests: page.map(pr => toRpcPullRequest(pr, repoId)),
            nextPageToken: skip + size < filtered.length ? String(skip + size) : '',
        });
    });

    return async () => {
        for (const pattern of rpcPatterns) await page.unroute(pattern);
    };
}

/**
 * The Connect error PullRequestService answers when the repo has no provider
 * sign-in: Unauthenticated with a PullRequestAccessError detail.
 */
export function unconfiguredError(detected: 'github' | 'ado' | null, remoteUrl: string) {
    const detail = create(PullRequestAccessErrorSchema, { reason: 'unconfigured', detected: detected ?? '', remoteUrl });
    return {
        code: 'unauthenticated',
        message: 'unconfigured',
        details: [{ type: PullRequestAccessErrorSchema.typeName, value: Buffer.from(toBinary(PullRequestAccessErrorSchema, detail)).toString('base64').replace(/=+$/, '') }],
    };
}

const RPC_STATES: Record<string, string> = {
    open: 'PULL_REQUEST_STATE_OPEN', draft: 'PULL_REQUEST_STATE_DRAFT', merged: 'PULL_REQUEST_STATE_MERGED',
    closed: 'PULL_REQUEST_STATE_CLOSED', abandoned: 'PULL_REQUEST_STATE_CLOSED',
};

/** A REST-shaped fixture pull request as PullRequestService proto JSON. */
export function toRpcPullRequest(pr: PullRequest, repoId: string) {
    const p = pr as PullRequest & Record<string, any>;
    return {
        number: Number(p.number ?? p.id),
        providerId: String(p.id ?? p.number ?? ''),
        url: p.url ?? '',
        title: p.title ?? '',
        state: p.isDraft ? 'PULL_REQUEST_STATE_DRAFT' : RPC_STATES[p.status] ?? 'PULL_REQUEST_STATE_OPEN',
        author: toRpcPerson(p.author),
        sourceBranch: p.sourceBranch ?? '',
        targetBranch: p.targetBranch ?? '',
        ...(p.createdAt ? { createdAt: p.createdAt } : {}),
        ...(p.updatedAt ? { updatedAt: p.updatedAt } : {}),
        ...(p.mergedAt ? { mergedAt: p.mergedAt } : {}),
        ...(p.closedAt ? { closedAt: p.closedAt } : {}),
        labels: (p.labels ?? []).map((l: unknown) => typeof l === 'string' ? l : (l as { name?: string }).name ?? ''),
        repoId,
        description: p.description ?? '',
        reviewers: (p.reviewers ?? []).map(toRpcReviewer),
        ...(p.mergeability?.state ? { mergeability: `MERGEABILITY_${String(p.mergeability.state).toUpperCase()}` } : {}),
        ...(p.autoMerge?.enabled ? { autoMerge: {
            state: `AUTO_MERGE_STATE_${String(p.autoMerge.state ?? 'armed').toUpperCase()}`,
            mergeMethod: p.autoMerge.mergeMethod ?? '', blockedReason: p.autoMerge.blockedReason ?? '',
        } } : {}),
        ...(p.headSha ? { headSha: p.headSha } : {}),
        ...(p.baseSha ? { baseSha: p.baseSha } : {}),
        ...(p.diffStats ? { diffStats: p.diffStats } : {}),
    };
}

// ── REST-shaped fixtures as PullRequestService proto JSON ────────────────────

const RPC_VOTES: Record<string, string> = {
    'approved': 'REVIEW_VOTE_APPROVED',
    'approved-with-suggestions': 'REVIEW_VOTE_APPROVED_WITH_SUGGESTIONS',
    'waiting-for-author': 'REVIEW_VOTE_WAITING_FOR_AUTHOR',
    'rejected': 'REVIEW_VOTE_REJECTED',
    'no-vote': 'REVIEW_VOTE_NONE',
};

function toRpcPerson(identity: { id?: string | number; displayName?: string; login?: string; avatarUrl?: string } | undefined) {
    return identity
        ? { id: String(identity.id ?? ''), name: identity.displayName ?? '', login: identity.login ?? '', avatarUrl: identity.avatarUrl ?? '' }
        : undefined;
}

function toRpcReviewer(reviewer: Reviewer) {
    return { person: toRpcPerson(reviewer.identity), vote: RPC_VOTES[reviewer.vote ?? ''] ?? 'REVIEW_VOTE_NONE', required: reviewer.isRequired ?? false };
}

function toRpcCommit(commit: PullRequestCommit) {
    return {
        sha: commit.id, shortSha: commit.shortId, subject: commit.subject, message: commit.message,
        author: toRpcPerson(commit.author), authoredAt: commit.authoredAt, url: commit.url ?? '',
    };
}

function toRpcCheck(check: PullRequestCheck) {
    // The RPC carries times, not durations: give a duration-only fixture a matching window.
    const completedAt = check.completedAt ?? (check.durationMs !== undefined ? '2026-01-01T00:00:00.000Z' : undefined);
    const startedAt = check.startedAt
        ?? (check.durationMs !== undefined && completedAt ? new Date(Date.parse(completedAt) - check.durationMs).toISOString() : undefined);
    return {
        id: check.id, name: check.name, group: check.group ?? '', state: check.status === 'unknown' ? 'CHECK_STATE_UNSPECIFIED' : `CHECK_STATE_${check.status.toUpperCase()}`,
        description: check.description ?? '', url: check.detailsUrl ?? '', source: check.source,
        ...(startedAt ? { startedAt } : {}), ...(completedAt ? { completedAt } : {}),
    };
}

function toRpcThread(thread: CommentThread) {
    const ctx = thread.threadContext ?? {};
    const start = ctx.startLine ?? ctx.line ?? 0;
    return {
        id: String(thread.id),
        resolved: thread.status === 'resolved' || thread.status === 'closed',
        status: thread.status ?? '',
        path: ctx.filePath ?? '',
        startLine: start,
        endLine: ctx.endLine ?? ctx.line ?? start,
        onOldSide: ctx.side === 'left',
        ...(thread.comments[0]?.createdAt ? { createdAt: thread.comments[0].createdAt } : {}),
        comments: thread.comments.map(comment => ({
            id: String(comment.id), author: toRpcPerson(comment.author), body: comment.body,
            ...(comment.createdAt ? { createdAt: comment.createdAt } : {}),
        })),
    };
}
