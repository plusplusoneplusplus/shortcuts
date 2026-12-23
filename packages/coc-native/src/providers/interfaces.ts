import type {
    CheckLog,
    Comment,
    CreateReviewThreadInput,
    MergePullRequestInput,
    MergePullRequestResult,
    SubmitReviewInput,
    SubmittedReview,
    CommentThread,
    CommentThreadStatus,
    CreatePullRequestInput,
    CreateWorkItemInput,
    PullRequest,
    PullRequestCheck,
    PullRequestCommit,
    Reviewer,
    SearchCriteria,
    UpdatePullRequestInput,
    UpdateWorkItemInput,
    WorkItem,
} from './types';

// ── Provider config interfaces ───────────────────────────────

export interface IProviderConfig {
    readonly providerType: string;
}

export interface AdoProviderConfig extends IProviderConfig {
    readonly providerType: 'ado';
    orgUrl: string;
    token: string;
    project?: string;
}

export interface GitHubProviderConfig extends IProviderConfig {
    readonly providerType: 'github';
    /** Personal access token or GitHub App installation token. */
    token: string;
    owner: string;
    repo: string;
    baseUrl?: string;
}

// ── Service interfaces ───────────────────────────────────────

export interface IPullRequestsService {
    listPullRequests(repositoryId: string, criteria?: SearchCriteria): Promise<PullRequest[]>;
    getPullRequest(repositoryId: string, pullRequestId: number | string, options?: { freshRefs?: boolean }): Promise<PullRequest>;
    createPullRequest(repositoryId: string, input: CreatePullRequestInput): Promise<PullRequest>;
    updatePullRequest(
        repositoryId: string,
        pullRequestId: number | string,
        update: UpdatePullRequestInput,
    ): Promise<PullRequest>;
    getThreads(repositoryId: string, pullRequestId: number | string): Promise<CommentThread[]>;
    createThread(
        repositoryId: string,
        pullRequestId: number | string,
        body: string,
    ): Promise<CommentThread>;
    getReviewers(repositoryId: string, pullRequestId: number | string, signal?: AbortSignal): Promise<Reviewer[]>;
    addReviewers(
        repositoryId: string,
        pullRequestId: number | string,
        reviewerIds: string[],
    ): Promise<Reviewer[]>;
    /** Returns the unified diff for a pull request. Optional — not all providers support this. */
    getDiff?(repositoryId: string, pullRequestId: number | string): Promise<string>;
    /** Returns the commits included in a pull request, oldest first. Optional — not all providers support this. */
    getCommits?(repositoryId: string, pullRequestId: number | string): Promise<PullRequestCommit[]>;
    /** The pull requests that contain a commit, open or merged, newest first. Optional. */
    listPullRequestsForCommit?(repositoryId: string, sha: string): Promise<PullRequest[]>;
    /**
     * Returns the provider-reported checks / CI statuses associated with a pull
     * request. Adapters should return the latest run per check/context (deduped
     * across retries). Optional — not all providers support this.
     */
    getChecks?(repositoryId: string, pullRequestId: number | string, headSha?: string, signal?: AbortSignal): Promise<PullRequestCheck[]>;
    /**
     * Raw bytes of a file at a commit. Rejects when the file or commit does
     * not exist. Optional — not all providers support this.
     */
    getFileBytes?(repositoryId: string, filePath: string, commitSha: string): Promise<Uint8Array>;
    /**
     * Enable or disable auto-merge (GitHub) / auto-complete (ADO) on a pull
     * request. Passing `enabled: false` disables it. Optional — not all
     * providers implement this.
     */
    setAutoMerge?(
        repositoryId: string,
        pullRequestId: number | string,
        enabled: boolean,
        opts?: { mergeMethod?: string },
    ): Promise<void>;
    /**
     * Post one review: a verdict, a body and line comments. GitHub posts a
     * pull request review; ADO posts each comment and the body as threads and
     * sets the user's vote. Optional.
     */
    submitReview?(repositoryId: string, pullRequestId: number | string, input: SubmitReviewInput): Promise<SubmittedReview>;
    /** Start a comment thread, general or on lines of a file. Optional. */
    createReviewThread?(repositoryId: string, pullRequestId: number | string, input: CreateReviewThreadInput): Promise<CommentThread>;
    /** Add a reply to a thread (ids as `getThreads` returns them). Optional. */
    replyToThread?(repositoryId: string, pullRequestId: number | string, threadId: string, body: string): Promise<Comment>;
    /** Resolve a thread, or reopen it with `resolved: false`. Optional. */
    setThreadResolved?(repositoryId: string, pullRequestId: number | string, threadId: string, resolved: boolean): Promise<void>;
    /**
     * Set a thread's state (ADO: active, fixed, won't fix, closed, by design,
     * pending). Providers without it only support resolve/reopen through
     * `setThreadResolved`. Optional.
     */
    setThreadStatus?(repositoryId: string, pullRequestId: number | string, threadId: string, status: CommentThreadStatus): Promise<void>;
    /**
     * Mark a reviewer required or optional; returns the updated reviewer.
     * Optional (ADO only; GitHub has no optional reviewers).
     */
    setReviewerRequired?(repositoryId: string, pullRequestId: number | string, reviewerId: string, required: boolean): Promise<Reviewer>;
    /**
     * The last `tailLines` lines of a check's log, for a check `getChecks`
     * returned. Rejects with `PullRequestPreconditionError` when the check has
     * no readable log (a legacy status, an external service). Optional.
     */
    getCheckLog?(repositoryId: string, pullRequestId: number | string, check: PullRequestCheck, tailLines: number): Promise<CheckLog>;
    /**
     * Merge (GitHub) or complete (ADO) the pull request now. Rejects with
     * `PullRequestPreconditionError` when it can't be merged. Optional.
     */
    mergePullRequest?(repositoryId: string, pullRequestId: number | string, input: MergePullRequestInput): Promise<MergePullRequestResult>;
    /**
     * The account this service acts as: GitHub id and login, or the ADO
     * identity id. Compare with `PullRequest.author`. Optional.
     */
    getViewer?(): Promise<{ id?: string; login?: string } | undefined>;
}

export interface IWorkItemsService {
    getWorkItem(id: number | string, projectId?: string): Promise<WorkItem>;
    getWorkItems(ids: Array<number | string>, projectId?: string): Promise<WorkItem[]>;
    createWorkItem(projectId: string, type: string, input: CreateWorkItemInput): Promise<WorkItem>;
    updateWorkItem(
        id: number | string,
        update: UpdateWorkItemInput,
        projectId?: string,
    ): Promise<WorkItem>;
    searchWorkItems(query: string, projectId?: string, top?: number): Promise<WorkItem[]>;
    getComments(workItemId: number | string, projectId?: string): Promise<Comment[]>;
    addComment(workItemId: number | string, body: string, projectId?: string): Promise<Comment>;
}
