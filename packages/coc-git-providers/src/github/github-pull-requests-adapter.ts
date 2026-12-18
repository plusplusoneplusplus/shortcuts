import type { GitHubRestApi } from './rest-client';
import type { IPullRequestsService } from '../providers/interfaces';
import { AutoMergeRefusedError, PullRequestPreconditionError, type AutoMergeRefusalReason } from '../providers/types';
import { GitHubGraphqlError, runGitHubGraphql } from './github-graphql';
import type {
    CheckLog,
    CheckStatus,
    Comment,
    CreateReviewThreadInput,
    MergePullRequestInput,
    MergePullRequestResult,
    ReviewCommentPosition,
    SubmitReviewInput,
    SubmittedReview,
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
} from '../providers/types';
import type {
    GitHubCheckRun,
    GitHubComment,
    GitHubCombinedStatusItem,
    GitHubCombinedStatusResponse,
    GitHubPullRequest,
    GitHubPullRequestCommit,
    GitHubReview,
    GitHubSearchPrItem,
    GitHubUser,
} from './types';

// ── auto-merge refusals ──────────────────────────────────────

interface EnableAutoMergeData {
    enablePullRequestAutoMerge?: { pullRequest?: { id?: string; autoMergeRequest?: { enabledAt?: string; mergeMethod?: string } | null } | null } | null;
}

/**
 * Sort GitHub's `enablePullRequestAutoMerge` refusal text into a reason.
 * GitHub words these as "Pull request is in clean status", "Pull request Auto
 * merge is not allowed for this repository", "... is in draft state", and so on
 * (sometimes with "Pull request" twice). Only `clean`/`not-ready` can pass on a
 * retry: right after a PR opens, its checks may not be registered yet.
 */
export function classifyAutoMergeRefusal(message: string): AutoMergeRefusedError {
    const text = message.trim() || 'GitHub refused to enable auto-merge';
    const lower = text.toLowerCase();
    const refuse = (reason: AutoMergeRefusalReason, transient: boolean) => new AutoMergeRefusedError(text, reason, transient);
    if (/\bclean status\b/.test(lower)) return refuse('clean', true);
    if (/\b(unknown|has_hooks) status\b|not (yet )?(been )?computed|being computed|try again/.test(lower)) return refuse('not-ready', true);
    if (/auto.?merge is not allowed|auto.?merge.*(disabled|not enabled) for this repo/.test(lower)) return refuse('not-allowed', false);
    if (/\bdraft\b/.test(lower)) return refuse('draft', false);
    if (/merge method|merging is not allowed/.test(lower)) return refuse('merge-method', false);
    if (/permission|not authorized|forbidden|must have (write|admin)/.test(lower)) return refuse('permission', false);
    return refuse('other', false);
}

// ── mapping helpers ──────────────────────────────────────────

function mapGitHubUser(user: GitHubUser | null | undefined): Identity {
    return {
        id: String(user?.id ?? ''),
        displayName: user?.name ?? user?.login ?? '',
        login: user?.login,
        email: user?.email ?? undefined,
        avatarUrl: user?.avatar_url,
    };
}

function mapGitHubPrStatus(pr: GitHubPullRequest): PullRequestStatus {
    if (pr.state === 'closed') {
        return pr.merged_at ? 'merged' : 'closed';
    }
    if (pr.draft) { return 'draft'; }
    return 'open';
}

function mapGitHubReviewVote(state: GitHubReview['state']): ReviewVote {
    switch (state) {
        case 'APPROVED':           return 'approved';
        case 'CHANGES_REQUESTED':  return 'rejected';
        case 'DISMISSED':          return 'no-vote';
        default:                   return 'no-vote';
    }
}

function mapGitHubMergeMethod(method: string | null | undefined): string | undefined {
    switch (method) {
        case 'merge':  return 'merge';
        case 'squash': return 'squash';
        case 'rebase': return 'rebase';
        default:       return undefined;
    }
}

/**
 * Map a GitHub PR's auto-merge config + mergeability into the canonical
 * `PullRequestAutoMerge` shape.
 *
 * `auto_merge` and `mergeable`/`mergeable_state` are only present on the
 * `pulls.get` (detail) response — `pulls.list` items report `not-enabled`.
 * When auto-merge is armed, the mergeability state decides blocked vs armed:
 *   - `mergeable === false` or `dirty`  → blocked (conflicts)
 *   - `blocked`                          → blocked (pending-review)
 *   - `unstable`                         → blocked (failing-checks)
 *   - otherwise (clean/behind/…)         → armed
 */
export function mapGitHubAutoMerge(pr: GitHubPullRequest): PullRequestAutoMerge {
    const autoMerge = pr.auto_merge;
    if (!autoMerge) {
        return { enabled: false, state: 'not-enabled' };
    }
    const base: PullRequestAutoMerge = {
        enabled: true,
        state: 'armed',
        enabledBy: autoMerge.enabled_by ? mapGitHubUser(autoMerge.enabled_by) : undefined,
        mergeMethod: mapGitHubMergeMethod(autoMerge.merge_method),
    };
    if (pr.mergeable === false || pr.mergeable_state === 'dirty') {
        return { ...base, state: 'blocked', blockedReason: 'conflicts' };
    }
    if (pr.mergeable_state === 'blocked') {
        return { ...base, state: 'blocked', blockedReason: 'pending-review' };
    }
    if (pr.mergeable_state === 'unstable') {
        return { ...base, state: 'blocked', blockedReason: 'failing-checks' };
    }
    return base;
}

function mapGitHubPullRequest(pr: GitHubPullRequest, owner: string, repo: string): PullRequest {
    return {
        id: pr.id,
        number: pr.number,
        title: pr.title,
        description: pr.body ?? '',
        author: mapGitHubUser(pr.user),
        sourceBranch: pr.head.ref,
        targetBranch: pr.base.ref,
        status: mapGitHubPrStatus(pr),
        isDraft: pr.draft,
        createdAt: new Date(pr.created_at),
        updatedAt: new Date(pr.updated_at),
        mergedAt: pr.merged_at ? new Date(pr.merged_at) : undefined,
        closedAt: pr.closed_at ? new Date(pr.closed_at) : undefined,
        url: pr.html_url,
        repositoryId: `${owner}/${repo}`,
        reviewers: [],
        labels: pr.labels.map(l => l.name),
        headSha: pr.head.sha,
        baseSha: pr.base.sha,
        mergeability: pr.mergeable === false || pr.mergeable_state === 'dirty'
            ? { state: 'conflicting' }
            : pr.mergeable_state === 'blocked'
                ? { state: 'blocked', blockedReason: 'Waiting for provider approvals or policies' }
                : pr.mergeable === true ? { state: 'mergeable' } : { state: 'unknown' },
        autoMerge: mapGitHubAutoMerge(pr),
        raw: pr,
    };
}

function mapGitHubSearchResultToPullRequest(item: GitHubSearchPrItem, owner: string, repo: string): PullRequest {
    const status: PullRequestStatus = item.pull_request?.merged_at ? 'merged'
        : item.state === 'closed' ? 'closed'
        : 'open';
    return {
        id: item.id,
        number: item.number,
        title: item.title,
        description: item.body ?? '',
        author: mapGitHubUser(item.user),
        sourceBranch: '',
        targetBranch: '',
        status,
        isDraft: item.draft ?? false,
        createdAt: new Date(item.created_at),
        updatedAt: new Date(item.updated_at),
        mergedAt: item.pull_request?.merged_at ? new Date(item.pull_request.merged_at) : undefined,
        closedAt: item.closed_at ? new Date(item.closed_at) : undefined,
        url: item.html_url,
        repositoryId: `${owner}/${repo}`,
        reviewers: [],
        labels: item.labels.map(l => l.name),
    };
}

function mapGitHubComment(c: GitHubComment): Comment {
    return {
        id: c.id,
        author: mapGitHubUser(c.user),
        body: c.body,
        createdAt: new Date(c.created_at),
        updatedAt: new Date(c.updated_at),
        url: c.html_url,
    };
}

function firstLine(text: string): string {
    const idx = text.indexOf('\n');
    return idx === -1 ? text : text.slice(0, idx);
}

function mapGitHubCommitIdentity(
    user: GitHubUser | null | undefined,
    fallbackName: string | null | undefined,
    fallbackEmail: string | null | undefined,
): Identity {
    return {
        id: user ? String(user.id) : '',
        displayName: user?.name ?? user?.login ?? fallbackName ?? '',
        email: user?.email ?? fallbackEmail ?? undefined,
        avatarUrl: user?.avatar_url,
    };
}

function parseGitHubCommitDate(value: string | null | undefined): Date {
    if (!value) return new Date(0);
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? new Date(0) : parsed;
}

function mapGitHubPullRequestCommit(c: GitHubPullRequestCommit): PullRequestCommit {
    const message = c.commit?.message ?? '';
    const authoredAt = parseGitHubCommitDate(c.commit?.author?.date);
    const committedAt = parseGitHubCommitDate(c.commit?.committer?.date);
    return {
        id: c.sha,
        shortId: c.sha.slice(0, 7),
        message,
        subject: firstLine(message),
        author: mapGitHubCommitIdentity(
            c.author ?? null,
            c.commit?.author?.name,
            c.commit?.author?.email,
        ),
        committer: mapGitHubCommitIdentity(
            c.committer ?? null,
            c.commit?.committer?.name,
            c.commit?.committer?.email,
        ),
        authoredAt,
        committedAt,
        url: c.html_url,
        raw: c,
    };
}

function parseGitHubDate(value: string | null | undefined): Date | undefined {
    if (!value) return undefined;
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function mapCheckRunStatus(run: GitHubCheckRun): CheckStatus {
    if (run.status === 'queued' || run.status === 'waiting' || run.status === 'pending') {
        return 'pending';
    }
    if (run.status === 'in_progress') {
        return 'running';
    }
    // completed — use conclusion
    switch (run.conclusion) {
        case 'success':         return 'success';
        case 'neutral':         return 'success';
        case 'failure':         return 'failure';
        case 'timed_out':       return 'failure';
        case 'cancelled':       return 'cancelled';
        case 'skipped':         return 'skipped';
        case 'stale':           return 'skipped';
        case 'action_required': return 'warning';
        default:                return 'unknown';
    }
}

function mapCheckRun(run: GitHubCheckRun): PullRequestCheck {
    const startedAt = parseGitHubDate(run.started_at);
    const completedAt = parseGitHubDate(run.completed_at);
    return {
        id: `check-${run.id}`,
        name: run.name,
        group: run.app?.name ?? run.app?.slug ?? undefined,
        status: mapCheckRunStatus(run),
        source: 'check',
        description: run.output?.summary ?? run.output?.title ?? undefined,
        detailsUrl: run.html_url ?? run.details_url ?? undefined,
        startedAt,
        completedAt,
        durationMs:
            startedAt && completedAt
                ? Math.max(0, completedAt.getTime() - startedAt.getTime())
                : undefined,
        raw: run,
    };
}

function mapCombinedStatusState(state: GitHubCombinedStatusItem['state']): CheckStatus {
    switch (state) {
        case 'success': return 'success';
        case 'failure': return 'failure';
        case 'error':   return 'failure';
        case 'pending': return 'pending';
        default:        return 'unknown';
    }
}

function mapCombinedStatusItem(item: GitHubCombinedStatusItem): PullRequestCheck {
    const startedAt = parseGitHubDate(item.created_at);
    const completedAt = parseGitHubDate(item.updated_at);
    return {
        id: `status-${item.id}`,
        name: item.context,
        group: undefined,
        status: mapCombinedStatusState(item.state),
        source: 'status',
        description: item.description ?? undefined,
        detailsUrl: item.target_url ?? undefined,
        startedAt,
        completedAt,
        durationMs:
            startedAt && completedAt
                ? Math.max(0, completedAt.getTime() - startedAt.getTime())
                : undefined,
        raw: item,
    };
}

function mapGitHubThreadContext(c: GitHubComment): CommentThread['threadContext'] | undefined {
    if (!c.path) return undefined;
    const side = c.side === 'LEFT' ? 'left' : c.side === 'RIGHT' ? 'right' : 'unknown';
    const line = c.line ?? c.original_line ?? undefined;
    const startLine = c.start_line ?? c.original_start_line ?? undefined;
    return {
        filePath: c.path,
        line,
        startLine,
        endLine: line,
        side,
    };
}

function mapGitHubReviewSummary(r: GitHubReview): CommentThread {
    const createdAt = r.submitted_at ? new Date(r.submitted_at) : new Date(0);
    return {
        id: `review-${r.id}`,
        comments: [{ id: `review-${r.id}`, author: mapGitHubUser(r.user), body: r.body ?? '', createdAt, url: r.html_url }],
        status: 'active',
        createdAt,
        kind: 'review-summary',
        canReply: false,
        canResolve: false,
    };
}

function mapGitHubConversationComment(c: GitHubComment): CommentThread {
    const comment = mapGitHubComment(c);
    return {
        id: `comment-${c.id}`,
        comments: [{ ...comment, id: `comment-${c.id}` }],
        status: 'active',
        createdAt: comment.createdAt,
        kind: 'comment',
        canReply: false,
        canResolve: false,
    };
}

/** A line comment thread's id is its first comment's numeric id; review bodies and conversation comments have none. */
function discussionId(threadId: string, what: string): number {
    if (!/^\d+$/.test(threadId)) {
        throw new PullRequestPreconditionError(`GitHub can't ${what} this comment: only line comment threads have replies and a resolved state`);
    }
    return Number(threadId);
}

interface GraphqlThreadsPage {
    repository?: { pullRequest?: { reviewThreads?: {
        pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
        nodes?: { id: string; isResolved: boolean; comments?: { nodes?: { databaseId?: number | null }[] } }[];
    } } };
}

const REVIEW_EVENT: Partial<Record<SubmitReviewInput['event'], string>> = {
    'approve': 'APPROVE', 'request-changes': 'REQUEST_CHANGES', 'comment': 'COMMENT',
};

/** GitHub's review comment position fields (`line`, `side`, and `start_*` for ranges). */
function githubPosition(p: ReviewCommentPosition): Record<string, unknown> {
    const side = p.side === 'left' ? 'LEFT' : 'RIGHT';
    const multi = p.startLine !== undefined && p.startLine > 0 && p.startLine < p.endLine;
    return {
        path: p.filePath.replace(/^\/+/, ''),
        line: p.endLine,
        side,
        ...(multi ? { start_line: p.startLine, start_side: side } : {}),
    };
}

/** HTTP status of a GitHub client rejection, when it has one. */
function statusOf(error: unknown): number | undefined {
    const status = (error as { status?: unknown } | null)?.status;
    return typeof status === 'number' ? status : undefined;
}

/** `2026-12-15T02:01:33.1234567Z ` at the start of each Actions log line. */
const LOG_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/;

/** The last `tail` lines of a log text, timestamps stripped. */
export function tailLogLines(text: string, tail: number): { lines: string[]; totalLines: number } {
    const all = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').map(l => l.replace(LOG_TIMESTAMP, ''));
    const lines = text === '' ? [] : all;
    return { lines: lines.slice(Math.max(0, lines.length - tail)), totalLines: lines.length };
}

// ── adapter ──────────────────────────────────────────────────

/**
 * Skeleton GitHub adapter implementing `IPullRequestsService` via
 * the GitHub REST API (`GitHubRestApi`: Octokit's method surface on the native
 * client). Supports PAT and GitHub App tokens.
 */
export class GitHubPullRequestsAdapter implements IPullRequestsService {
    private readonly owner: string;
    private readonly repo: string;

    constructor(
        private readonly octokit: GitHubRestApi,
        ownerRepo: { owner: string; repo: string },
    ) {
        this.owner = ownerRepo.owner;
        this.repo = ownerRepo.repo;
    }

    async listPullRequests(_repositoryId: string, criteria?: SearchCriteria): Promise<PullRequest[]> {
        // When authorId is specified, use GitHub Search API to find PRs by that author
        if (criteria?.authorId) {
            return this.listPullRequestsByAuthor(criteria);
        }

        const state = criteria?.status === 'closed' || criteria?.status === 'merged' ? 'closed'
            : criteria?.status === 'open' ? 'open'
            : 'open';
        const perPage = Math.min(Math.max(criteria?.top ?? 30, 1), 100);
        const page = criteria?.skip && criteria.skip > 0
            ? Math.floor(criteria.skip / perPage) + 1
            : undefined;

        const { data } = await this.octokit.pulls.list({
            owner: this.owner,
            repo: this.repo,
            state,
            head: criteria?.sourceBranch ? `${this.owner}:${criteria.sourceBranch}` : undefined,
            base: criteria?.targetBranch,
            per_page: perPage,
            page,
        });

        return (data as unknown as GitHubPullRequest[]).map(pr =>
            mapGitHubPullRequest(pr, this.owner, this.repo),
        );
    }

    /**
     * Fetch PRs by a specific author using GitHub Search API.
     * The authorId should be a GitHub login (username). If it's a numeric ID,
     * we fall back to fetching all PRs and filtering by author ID.
     */
    private async listPullRequestsByAuthor(criteria: SearchCriteria): Promise<PullRequest[]> {
        const authorId = criteria.authorId!;
        const state = criteria.status === 'closed' || criteria.status === 'merged' ? 'closed' : 'open';
        const isState = state === 'closed' ? 'is:closed' : 'is:open';
        const perPage = Math.min(Math.max(criteria.top ?? 30, 1), 100);

        // Try Search API with author qualifier (works with GitHub login)
        const q = `is:pr ${isState} repo:${this.owner}/${this.repo} author:${authorId}`;

        try {
            const { data } = await this.octokit.search.issuesAndPullRequests({
                q,
                sort: 'updated',
                order: 'desc',
                per_page: perPage,
            });

            return data.items.map(item => mapGitHubSearchResultToPullRequest(
                item as unknown as GitHubSearchPrItem,
                this.owner,
                this.repo,
            ));
        } catch {
            // If search fails (e.g. authorId is numeric not a login), fall back
            // to fetching all PRs and filtering by author ID
            const allPrs = await this.listPullRequests('', {
                ...criteria,
                authorId: undefined,
                top: 100,
            });
            return allPrs.filter(pr => pr.author.id === authorId);
        }
    }

    async getPullRequest(_repositoryId: string, pullRequestId: number | string): Promise<PullRequest> {
        const { data } = await this.octokit.pulls.get({
            owner: this.owner,
            repo: this.repo,
            pull_number: Number(pullRequestId),
        });

        return mapGitHubPullRequest(data as unknown as GitHubPullRequest, this.owner, this.repo);
    }

    async createPullRequest(_repositoryId: string, input: CreatePullRequestInput): Promise<PullRequest> {
        const { data } = await this.octokit.pulls.create({
            owner: this.owner,
            repo: this.repo,
            title: input.title,
            body: input.description,
            head: input.sourceBranch,
            base: input.targetBranch,
            draft: input.isDraft,
        });

        return mapGitHubPullRequest(data as unknown as GitHubPullRequest, this.owner, this.repo);
    }

    async updatePullRequest(
        _repositoryId: string,
        pullRequestId: number | string,
        update: UpdatePullRequestInput,
    ): Promise<PullRequest> {
        const { data } = await this.octokit.pulls.update({
            owner: this.owner,
            repo: this.repo,
            pull_number: Number(pullRequestId),
            title: update.title,
            body: update.description,
        });

        return mapGitHubPullRequest(data as unknown as GitHubPullRequest, this.owner, this.repo);
    }

    /**
     * Line comment threads (replies grouped under their first comment), plus
     * the pull request's conversation: review bodies (`review-<id>`) and
     * general comments (`comment-<id>`), which GitHub can't reply to in a
     * thread or resolve. Oldest first.
     */
    async getThreads(_repositoryId: string, pullRequestId: number | string): Promise<CommentThread[]> {
        const pullNumber = Number(pullRequestId);
        // One after another, so the requests go out in a fixed order.
        const comments = await this.readAllPages<GitHubComment>(page => this.octokit.pulls.listReviewComments({
            owner: this.owner, repo: this.repo, pull_number: pullNumber, per_page: 100, page,
        }));
        const reviews = await this.readAllPages<GitHubReview>(page => this.octokit.pulls.listReviews({
            owner: this.owner, repo: this.repo, pull_number: pullNumber, per_page: 100, page,
        })).catch(() => [] as GitHubReview[]);
        const issueComments = await this.readAllPages<GitHubComment>(page => this.octokit.issues.listComments({
            owner: this.owner, repo: this.repo, issue_number: pullNumber, per_page: 100, page,
        })).catch(() => [] as GitHubComment[]);
        const resolved = await this.readResolvedThreads(pullNumber).catch(() => undefined);

        // Review comments are flat; replies point at the thread's first comment.
        const threads = new Map<number, CommentThread>();
        for (const c of comments) {
            const rootId = c.in_reply_to_id ?? c.id;
            const thread = threads.get(rootId);
            if (thread) {
                thread.comments.push(mapGitHubComment(c));
                continue;
            }
            threads.set(rootId, {
                id: rootId,
                comments: [mapGitHubComment(c)],
                status: resolved?.get(rootId) ? 'resolved' : 'active',
                createdAt: new Date(c.created_at),
                threadContext: mapGitHubThreadContext(c),
                kind: 'discussion',
                canReply: true,
                canResolve: true,
            });
        }
        const conversation: CommentThread[] = [
            ...reviews.filter(r => r.body?.trim() && r.state !== 'PENDING').map(mapGitHubReviewSummary),
            ...issueComments.map(mapGitHubConversationComment),
        ];
        return [...threads.values(), ...conversation].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    }

    private async readAllPages<T>(read: (page: number) => Promise<{ data: unknown }>): Promise<T[]> {
        const out: T[] = [];
        for (let page = 1; page <= 50; page++) {
            const { data } = await read(page);
            const items = (data ?? []) as T[];
            out.push(...items);
            if (items.length < 100) break;
        }
        return out;
    }

    /** Whether each review thread is resolved, keyed by its first comment's id (GraphQL only). */
    private async readResolvedThreads(pullNumber: number): Promise<Map<number, boolean>> {
        const out = new Map<number, boolean>();
        for (const t of await this.listGraphqlThreads(pullNumber)) {
            if (t.rootId !== undefined) out.set(t.rootId, t.isResolved);
        }
        return out;
    }

    private async listGraphqlThreads(pullNumber: number): Promise<{ id: string; isResolved: boolean; rootId?: number }[]> {
        const out: { id: string; isResolved: boolean; rootId?: number }[] = [];
        let after: string | null = null;
        for (let i = 0; i < 20; i++) {
            const data: GraphqlThreadsPage = await runGitHubGraphql<GraphqlThreadsPage>(this.octokit,
                `query($owner:String!,$repo:String!,$n:Int!,$after:String){repository(owner:$owner,name:$repo){pullRequest(number:$n){reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor} nodes{id isResolved comments(first:1){nodes{databaseId}}}}}}}`,
                { owner: this.owner, repo: this.repo, n: pullNumber, after },
            );
            const page = data.repository?.pullRequest?.reviewThreads;
            for (const node of page?.nodes ?? []) {
                out.push({ id: node.id, isResolved: node.isResolved, rootId: node.comments?.nodes?.[0]?.databaseId ?? undefined });
            }
            if (!page?.pageInfo?.hasNextPage) break;
            after = page.pageInfo.endCursor ?? null;
        }
        return out;
    }

    async createThread(
        _repositoryId: string,
        pullRequestId: number | string,
        body: string,
    ): Promise<CommentThread> {
        const { data } = await this.octokit.issues.createComment({
            owner: this.owner,
            repo: this.repo,
            issue_number: Number(pullRequestId),
            body,
        });

        // A general comment is a conversation comment: no replies, no resolved state.
        return mapGitHubConversationComment(data as unknown as GitHubComment);
    }

    async getReviewers(_repositoryId: string, pullRequestId: number | string, signal?: AbortSignal): Promise<Reviewer[]> {
        const reviews: GitHubReview[] = [];
        for (let page = 1; ; page++) {
            signal?.throwIfAborted();
            const { data } = await this.octokit.pulls.listReviews({
                owner: this.owner,
                repo: this.repo,
                pull_number: Number(pullRequestId),
                per_page: 100,
                page,
            });
            reviews.push(...data as unknown as GitHubReview[]);
            if (data.length < 100) break;
        }

        signal?.throwIfAborted();
        return reviews.map(r => ({
            identity: mapGitHubUser(r.user),
            vote: mapGitHubReviewVote(r.state),
            isRequired: false,
        }));
    }

    async addReviewers(
        _repositoryId: string,
        pullRequestId: number | string,
        reviewerIds: string[],
    ): Promise<Reviewer[]> {
        await this.octokit.pulls.requestReviewers({
            owner: this.owner,
            repo: this.repo,
            pull_number: Number(pullRequestId),
            reviewers: reviewerIds,
        });

        return this.getReviewers(_repositoryId, pullRequestId);
    }

    async getDiff(_repositoryId: string, pullRequestId: number | string): Promise<string> {
        const response = await this.octokit.request(
            'GET /repos/{owner}/{repo}/pulls/{pull_number}',
            {
                owner: this.owner,
                repo: this.repo,
                pull_number: Number(pullRequestId),
                headers: {
                    accept: 'application/vnd.github.diff',
                },
            },
        );
        return String(response.data ?? '');
    }

    async getCommits(_repositoryId: string, pullRequestId: number | string): Promise<PullRequestCommit[]> {
        const { data } = await this.octokit.pulls.listCommits({
            owner: this.owner,
            repo: this.repo,
            pull_number: Number(pullRequestId),
            per_page: 100,
        });

        return (data as unknown as GitHubPullRequestCommit[]).map(mapGitHubPullRequestCommit);
    }

    async getChecks(_repositoryId: string, pullRequestId: number | string, expectedHeadSha?: string, signal?: AbortSignal): Promise<PullRequestCheck[]> {
        signal?.throwIfAborted();
        // Resolve the head SHA for the PR.
        const prData = expectedHeadSha ? undefined : (await this.octokit.pulls.get({
            owner: this.owner,
            repo: this.repo,
            pull_number: Number(pullRequestId),
        })).data;
        const headSha = expectedHeadSha ?? prData?.head.sha;
        if (!headSha) return [];

        // Check runs and legacy statuses are independent reads of the same
        // commit: ask for both at once instead of one after the other.
        const [runs, statuses] = await Promise.all([
            // Modern check-runs (GitHub Apps). Best-effort: failures here should
            // not also break the legacy status fetch.
            (async (): Promise<PullRequestCheck[]> => {
                const out: PullRequestCheck[] = [];
                try {
                    for (let page = 1; ; page++) {
                        signal?.throwIfAborted();
                        const { data } = await this.octokit.checks.listForRef({
                            owner: this.owner,
                            repo: this.repo,
                            ref: headSha,
                            per_page: 100,
                            page,
                        });
                        const pageRuns = (data as unknown as { check_runs: GitHubCheckRun[] }).check_runs;
                        for (const run of pageRuns) out.push(mapCheckRun(run));
                        if (pageRuns.length < 100) break;
                    }
                } catch (error) {
                    signal?.throwIfAborted();
                    if (expectedHeadSha) throw error;
                    // Token may lack `checks:read` — fall through to combined status.
                }
                return out;
            })(),
            // Legacy combined commit-status (per-context). Best-effort.
            (async (): Promise<PullRequestCheck[]> => {
                const out: PullRequestCheck[] = [];
                try {
                    for (let page = 1; ; page++) {
                        signal?.throwIfAborted();
                        const { data } = await this.octokit.repos.getCombinedStatusForRef({
                            owner: this.owner,
                            repo: this.repo,
                            ref: headSha,
                            per_page: 100,
                            page,
                        });
                        const items = (data as unknown as GitHubCombinedStatusResponse).statuses;
                        for (const item of items) out.push(mapCombinedStatusItem(item));
                        if (items.length < 100) break;
                    }
                } catch (error) {
                    signal?.throwIfAborted();
                    if (expectedHeadSha) throw error;
                    // Some repos may have neither checks nor statuses configured.
                }
                return out;
            })(),
        ]);
        const checks = [...runs, ...statuses];

        signal?.throwIfAborted();
        return checks;
    }

    async getFileBytes(_repositoryId: string, filePath: string, commitSha: string): Promise<Uint8Array> {
        const { data } = await this.octokit.repos.getContent({
            owner: this.owner,
            repo: this.repo,
            path: filePath.replace(/^\/+/, ''),
            ref: commitSha,
        });
        const file = data as { type?: string; content?: string; encoding?: string; sha?: string; size?: number };
        if (Array.isArray(data) || file.type !== 'file') throw new Error(`${filePath} is not a file at ${commitSha}`);
        if (file.encoding === 'base64' && typeof file.content === 'string' && (file.content || !file.size)) {
            return Buffer.from(file.content, 'base64');
        }
        // Files over 1 MB come back without content; the blob API serves up to 100 MB.
        const { data: blob } = await this.octokit.git.getBlob({ owner: this.owner, repo: this.repo, file_sha: file.sha! });
        return Buffer.from(blob.content, blob.encoding === 'base64' ? 'base64' : 'utf8');
    }

    async setAutoMerge(
        _repositoryId: string,
        pullRequestId: number | string,
        enabled: boolean,
        opts?: { mergeMethod?: string },
    ): Promise<void> {
        const { data: pr } = await this.octokit.pulls.get({
            owner: this.owner,
            repo: this.repo,
            pull_number: Number(pullRequestId),
        });
        const nodeId = (pr as unknown as { node_id: string }).node_id;
        if (!enabled) {
            await runGitHubGraphql(this.octokit,
                `mutation($id:ID!){disablePullRequestAutoMerge(input:{pullRequestId:$id}){pullRequest{id}}}`,
                { id: nodeId });
            return;
        }
        const mergeMethod = opts?.mergeMethod?.toUpperCase() ?? 'SQUASH';
        let data: EnableAutoMergeData;
        try {
            data = await runGitHubGraphql<EnableAutoMergeData>(this.octokit,
                `mutation($id:ID!,$m:PullRequestMergeMethod!){enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:$m}){pullRequest{id autoMergeRequest{enabledAt mergeMethod}}}}`,
                { id: nodeId, m: mergeMethod });
        } catch (err) {
            if (err instanceof GitHubGraphqlError) throw classifyAutoMergeRefusal(err.message);
            throw err;
        }
        if (!data?.enablePullRequestAutoMerge?.pullRequest?.autoMergeRequest) {
            throw new AutoMergeRefusedError(
                'GitHub accepted the auto-merge request, but the pull request shows no auto-merge.', 'not-enabled', true);
        }
    }

    async submitReview(_repositoryId: string, pullRequestId: number | string, input: SubmitReviewInput): Promise<SubmittedReview> {
        const event = REVIEW_EVENT[input.event];
        if (!event) {
            throw new PullRequestPreconditionError(`GitHub has no "${input.event}" review; use approve, request changes or comment`);
        }
        if (event === 'REQUEST_CHANGES' && !input.body?.trim()) {
            // Keep the words "body" and "request changes": the iOS app matches them to ask for a comment.
            throw new PullRequestPreconditionError('GitHub needs a review body to request changes');
        }
        const { data } = await this.octokit.request<{ id: number; html_url?: string }>(
            'POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews',
            {
                owner: this.owner,
                repo: this.repo,
                pull_number: Number(pullRequestId),
                event,
                ...(input.body ? { body: input.body } : {}),
                ...(input.comments?.length
                    ? { comments: input.comments.map(c => ({ ...githubPosition(c), body: c.body })) }
                    : {}),
            },
        );
        return { id: String(data.id), url: data.html_url };
    }

    async createReviewThread(_repositoryId: string, pullRequestId: number | string, input: CreateReviewThreadInput): Promise<CommentThread> {
        if (!input.position) {
            return this.createThread(_repositoryId, pullRequestId, input.body);
        }
        const { data: pr } = await this.octokit.pulls.get({ owner: this.owner, repo: this.repo, pull_number: Number(pullRequestId) });
        const { data } = await this.octokit.request<GitHubComment>(
            'POST /repos/{owner}/{repo}/pulls/{pull_number}/comments',
            {
                owner: this.owner,
                repo: this.repo,
                pull_number: Number(pullRequestId),
                commit_id: (pr as unknown as GitHubPullRequest).head.sha,
                body: input.body,
                ...githubPosition(input.position),
            },
        );
        return {
            id: data.id,
            comments: [mapGitHubComment(data)],
            status: 'active',
            createdAt: new Date(data.created_at),
            threadContext: mapGitHubThreadContext(data),
            kind: 'discussion',
            canReply: true,
            canResolve: true,
        };
    }

    async replyToThread(_repositoryId: string, pullRequestId: number | string, threadId: string, body: string): Promise<Comment> {
        const { data } = await this.octokit.request<GitHubComment>(
            'POST /repos/{owner}/{repo}/pulls/{pull_number}/comments/{comment_id}/replies',
            { owner: this.owner, repo: this.repo, pull_number: Number(pullRequestId), comment_id: discussionId(threadId, 'reply to'), body },
        );
        return mapGitHubComment(data);
    }

    async setThreadResolved(_repositoryId: string, pullRequestId: number | string, threadId: string, resolved: boolean): Promise<void> {
        const rootId = discussionId(threadId, resolved ? 'resolve' : 'reopen');
        const thread = (await this.listGraphqlThreads(Number(pullRequestId))).find(t => t.rootId === rootId);
        if (!thread) {
            throw Object.assign(new Error(`Review thread ${threadId} not found`), { status: 404 });
        }
        if (thread.isResolved === resolved) return;
        const mutation = resolved ? 'resolveReviewThread' : 'unresolveReviewThread';
        await runGitHubGraphql(this.octokit,
            `mutation($id:ID!){${mutation}(input:{threadId:$id}){thread{id}}}`,
            { id: thread.id },
        );
    }

    async getCheckLog(_repositoryId: string, _pullRequestId: number | string, check: PullRequestCheck, tailLines: number): Promise<CheckLog> {
        const jobId = /^check-(\d+)$/.exec(check.id)?.[1];
        if (!jobId) {
            throw new PullRequestPreconditionError(`${check.name} is a commit status, which has no log on GitHub`);
        }
        let text: string;
        try {
            const { data } = await this.octokit.request<unknown>(
                'GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs',
                { owner: this.owner, repo: this.repo, job_id: Number(jobId) },
            );
            text = typeof data === 'string' ? data
                : data instanceof Uint8Array || data instanceof ArrayBuffer ? Buffer.from(data as Uint8Array).toString('utf8')
                : '';
        } catch (error) {
            // Check runs from other apps (not GitHub Actions) have no job log.
            if (statusOf(error) === 404) {
                throw new PullRequestPreconditionError(`${check.name} is not a GitHub Actions job, or its log has expired`);
            }
            throw error;
        }
        return { ...tailLogLines(text, tailLines), step: check.name, url: check.detailsUrl };
    }

    async mergePullRequest(_repositoryId: string, pullRequestId: number | string, input: MergePullRequestInput): Promise<MergePullRequestResult> {
        try {
            const { data } = await this.octokit.request<{ merged?: boolean; sha?: string; message?: string }>(
                'PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge',
                {
                    owner: this.owner,
                    repo: this.repo,
                    pull_number: Number(pullRequestId),
                    ...(input.mergeMethod ? { merge_method: input.mergeMethod } : {}),
                    ...(input.commitTitle ? { commit_title: input.commitTitle } : {}),
                    ...(input.commitMessage ? { commit_message: input.commitMessage } : {}),
                    ...(input.expectedHeadSha ? { sha: input.expectedHeadSha } : {}),
                },
            );
            if (data.merged === false) {
                throw new PullRequestPreconditionError(data.message || 'GitHub did not merge the pull request');
            }
            if (input.deleteSourceBranch) await this.deleteHeadBranch(Number(pullRequestId));
            return { merged: true, mergeCommitSha: data.sha };
        } catch (error) {
            const status = statusOf(error);
            // 405: not mergeable (checks, reviews, conflicts, method not allowed); 409: head moved.
            if (status === 405 || status === 409 || status === 422) {
                throw new PullRequestPreconditionError(error instanceof Error ? error.message : String(error));
            }
            throw error;
        }
    }

    private viewer?: Promise<{ id?: string; login?: string } | undefined>;

    /** The signed-in GitHub account, read once per adapter; a failed read is retried next time. */
    async getViewer(): Promise<{ id?: string; login?: string } | undefined> {
        this.viewer ??= this.octokit.users.getAuthenticated({}).then(({ data }) => ({
            id: (data as { id?: unknown }).id === undefined ? undefined : String((data as { id?: unknown }).id),
            login: data.login,
        }));
        try {
            return await this.viewer;
        } catch (error) {
            this.viewer = undefined;
            throw error;
        }
    }

    /** Best-effort: delete a merged pull request's branch when it lives in this repo. */
    private async deleteHeadBranch(pullNumber: number): Promise<void> {
        try {
            const { data } = await this.octokit.pulls.get({ owner: this.owner, repo: this.repo, pull_number: pullNumber });
            const head = (data as unknown as { head: { ref: string; repo?: { full_name?: string } | null } }).head;
            if (head.repo?.full_name?.toLowerCase() !== `${this.owner}/${this.repo}`.toLowerCase()) return;
            await this.octokit.request('DELETE /repos/{owner}/{repo}/git/refs/{ref}', {
                owner: this.owner, repo: this.repo, ref: `heads/${head.ref}`,
            });
        } catch {
            // The merge went through; a branch left behind is harmless.
        }
    }
}
