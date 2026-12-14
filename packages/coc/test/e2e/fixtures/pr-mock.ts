import type { Page, Route } from '@playwright/test';
import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-shared';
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

interface MockCoworkerCandidate {
    id: string;
    displayName: string;
    login?: string;
    email?: string;
    avatarUrl?: string;
    prCount: number;
    isInRoster?: boolean;
}

export interface PrMockOptions {
    pullRequests?: PullRequest[];
    coworkerCandidates?: MockCoworkerCandidate[];
    coworkerCandidateError?: {
        status: number;
        body?: unknown;
    };
    /** Holds the candidate response until a test explicitly releases it. */
    coworkerCandidateResponseGate?: Promise<void>;
    coworkerCandidateDelayMs?: number;
    prDetail?: PullRequest;
    threads?: CommentThread[];
    reviewers?: Reviewer[];
    /** Body for GET /pull-requests/:id/diff (text/plain). Defaults to empty. */
    diff?: string;
    /** Commits answered by PullRequestService.ListPullRequestCommits. Defaults to `MOCK_PR_COMMITS`. */
    commits?: PullRequestCommit[];
    /** Checks answered by PullRequestService.ListPullRequestChecks. Defaults to `MOCK_PR_CHECKS`. */
    checks?: PullRequestCheck[];
    unconfigured?: boolean;
    detectedProvider?: 'github' | 'ado' | null;
    remoteUrl?: string;
}

function buildCoworkerCandidatesFromPullRequests(pullRequests: readonly PullRequest[]): MockCoworkerCandidate[] {
    const byKey = new Map<string, MockCoworkerCandidate>();

    for (const pr of pullRequests) {
        const displayName = pr.author?.displayName?.trim();
        if (!displayName) continue;
        const id = pr.author?.id == null ? '' : String(pr.author.id).trim();
        const key = id ? `id:${id}` : `name:${displayName.toLowerCase()}`;
        const existing = byKey.get(key);
        if (existing) {
            existing.prCount += 1;
            existing.email ??= pr.author?.email;
            existing.avatarUrl ??= pr.author?.avatarUrl;
            continue;
        }
        byKey.set(key, {
            id,
            displayName,
            ...(pr.author?.login ? { login: pr.author.login } : {}),
            ...(pr.author?.email ? { email: pr.author.email } : {}),
            ...(pr.author?.avatarUrl ? { avatarUrl: pr.author.avatarUrl } : {}),
            prCount: 1,
        });
    }

    return [...byKey.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
}

function coworkerCandidateMatches(candidate: MockCoworkerCandidate, query: string): boolean {
    const normalizedQuery = query.toLowerCase();
    return candidate.displayName.toLowerCase().includes(normalizedQuery) ||
        (candidate.login?.toLowerCase().includes(normalizedQuery) ?? false) ||
        (candidate.email?.toLowerCase().includes(normalizedQuery) ?? false) ||
        candidate.id.toLowerCase().includes(normalizedQuery);
}

export async function setupPrRoutes(
    page: Page,
    serverUrl: string,
    repoId: string,
    options: PrMockOptions = {},
): Promise<() => Promise<void>> {
    const {
        pullRequests = MOCK_PR_LIST,
        coworkerCandidates,
        coworkerCandidateError,
        coworkerCandidateResponseGate,
        coworkerCandidateDelayMs = 0,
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

    const originId = resolveCanonicalOriginId({ workspaceId: repoId, remoteUrl });
    const aggregateOriginId = resolveCanonicalOriginId({ workspaceId: '__all' });
    const bases = [
        `${serverUrl}/api/origins/${encodeURIComponent(originId)}/pull-requests`,
        `${serverUrl}/api/origins/${encodeURIComponent(aggregateOriginId)}/pull-requests`,
    ];

    // Threads, reviewers, commits and checks are PullRequestService RPCs.
    const rpcPattern = (method: string) => `${serverUrl}/rpc/coc.v1.PullRequestService/${method}`;
    const rpcPatterns = ['ListReviewThreads', 'ListReviewers', 'ListPullRequestCommits', 'ListPullRequestChecks'].map(rpcPattern);
    const diffPatterns      = bases.map(base => `${base}/**/diff**`);
    const coworkerCandidatesPatterns = bases.map(base => `${base}/coworker-candidates?*`);
    const baseUrls = bases.map(base => new URL(base));
    const collectionSegments = new Set([
        'recent-opened',
        'coworker-candidates',
        'coworker-roster',
        'review-history',
        'suggestions',
    ]);
    const detailPattern = (url: URL) => {
        return baseUrls.some(baseUrl => {
            if (url.origin !== baseUrl.origin) return false;
            const prefix = `${baseUrl.pathname}/`;
            if (!url.pathname.startsWith(prefix)) return false;
            const rest = decodeURIComponent(url.pathname.slice(prefix.length));
            return rest.length > 0 && !rest.includes('/') && !collectionSegments.has(rest);
        });
    };
    const listPatterns = bases.map(base => `${base}?*`);

    const unconfiguredBody = {
        error: 'unconfigured',
        detected: detectedProvider,
        remoteUrl,
    };
    const candidateSource = coworkerCandidates ?? buildCoworkerCandidatesFromPullRequests(pullRequests);

    const fulfillRpc = (route: Route, body: unknown) => unconfigured
        ? route.fulfill({ status: 401, json: { code: 'unauthenticated', message: 'unconfigured' } })
        : route.fulfill({ status: 200, json: body });
    await page.route(rpcPattern('ListReviewThreads'), route => fulfillRpc(route, { threads: threads.map(toRpcThread) }));
    await page.route(rpcPattern('ListReviewers'), route => fulfillRpc(route, { reviewers: reviewers.map(toRpcReviewer) }));
    await page.route(rpcPattern('ListPullRequestCommits'), route => fulfillRpc(route, { commits: commits.map(toRpcCommit) }));
    await page.route(rpcPattern('ListPullRequestChecks'), route => fulfillRpc(route, { checks: checks.map(toRpcCheck) }));

    const diffHandler = (route: Route) => {
        if (unconfigured) {
            return route.fulfill({ status: 401, json: unconfiguredBody });
        }
        return route.fulfill({
            status: 200,
            headers: { 'content-type': 'text/plain' },
            body: diff,
        });
    };
    for (const pattern of diffPatterns) await page.route(pattern, diffHandler);

    const coworkerCandidatesHandler = async (route: Route) => {
        if (unconfigured) {
            return route.fulfill({ status: 401, json: unconfiguredBody });
        }
        if (coworkerCandidateError) {
            return route.fulfill({
                status: coworkerCandidateError.status,
                json: coworkerCandidateError.body ?? { error: 'candidate search failed' },
            });
        }
        if (coworkerCandidateResponseGate) {
            await coworkerCandidateResponseGate;
        }
        if (coworkerCandidateDelayMs > 0) {
            await new Promise(resolve => setTimeout(resolve, coworkerCandidateDelayMs));
        }
        const url = new URL(route.request().url());
        const query = (url.searchParams.get('query') ?? '').trim();
        if (query.length < 2) {
            return route.fulfill({
                status: 400,
                json: { error: 'query must be at least 2 characters', minimumQueryLength: 2 },
            });
        }
        const topRaw = Number(url.searchParams.get('top') ?? '20');
        const top = Number.isFinite(topRaw) && topRaw > 0 ? Math.min(Math.floor(topRaw), 50) : 20;
        const matching = candidateSource.filter(candidate => coworkerCandidateMatches(candidate, query));
        const candidates = matching.slice(0, top);
        return route.fulfill({
            status: 200,
            json: {
                candidates,
                total: matching.length,
                query,
                minimumQueryLength: 2,
                fetchedAt: Date.now(),
                scannedPullRequests: pullRequests.length,
                truncated: matching.length > candidates.length,
            },
        });
    };
    for (const pattern of coworkerCandidatesPatterns) await page.route(pattern, coworkerCandidatesHandler);

    // single PR detail — must come after sub-resources, before list
    await page.route(detailPattern, (route) => {
        if (unconfigured) {
            return route.fulfill({ status: 401, json: unconfiguredBody });
        }
        return route.fulfill({ status: 200, json: prDetail });
    });

    // list (filter by status query param to simulate server-side filtering;
    //       'open' returns all provided PRs to match initial-load test expectations)
    const listHandler = (route: Route) => {
        if (unconfigured) {
            return route.fulfill({ status: 401, json: unconfiguredBody });
        }
        const url = new URL(route.request().url());
        const statusParam = url.searchParams.get('status');
        const topRaw = Number(url.searchParams.get('top') ?? '0');
        const skipRaw = Number(url.searchParams.get('skip') ?? '0');
        const top = Number.isFinite(topRaw) && topRaw > 0 ? Math.floor(topRaw) : undefined;
        const skip = Number.isFinite(skipRaw) && skipRaw > 0 ? Math.floor(skipRaw) : 0;
        const filtered =
            !statusParam || statusParam === 'open' || statusParam === 'all'
                ? pullRequests
                : pullRequests.filter(pr => pr.status === statusParam);
        const page = top === undefined ? filtered.slice(skip) : filtered.slice(skip, skip + top);
        return route.fulfill({
            status: 200,
            json: { pullRequests: page, total: filtered.length },
        });
    };
    for (const pattern of listPatterns) await page.route(pattern, listHandler);

    return async () => {
        for (const pattern of rpcPatterns) await page.unroute(pattern);
        for (const pattern of diffPatterns) await page.unroute(pattern);
        for (const pattern of coworkerCandidatesPatterns) await page.unroute(pattern);
        await page.unroute(detailPattern);
        for (const pattern of listPatterns) await page.unroute(pattern);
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
