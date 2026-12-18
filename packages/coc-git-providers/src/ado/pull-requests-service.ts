import type {
    GitCommitRef,
    GitPullRequest,
    GitPullRequestSearchCriteria,
    GitPullRequestCommentThread,
    GitPullRequestStatus,
    GitStatus,
    IdentityRefWithVote,
    GitPullRequestIteration,
    GitPullRequestIterationChanges,
    GitPullRequestChange,
    GitVersionDescriptor,
    Comment,
} from 'azure-devops-node-api/interfaces/GitInterfaces';
import type { Timeline } from 'azure-devops-node-api/interfaces/BuildInterfaces';
import type { PolicyEvaluationRecord } from 'azure-devops-node-api/interfaces/PolicyInterfaces';
import {
    GitStatusState,
    VersionControlChangeType,
    GitVersionType,
    PullRequestStatus,
} from './contracts';
import type { AdoBuildApi, AdoConnection, AdoGitApi, AdoPolicyApi } from './rest-client';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';

export type { GitPullRequest, GitPullRequestSearchCriteria, GitPullRequestCommentThread };
export type { IdentityRefWithVote };
export type { GitPullRequestIteration, GitPullRequestIterationChanges, GitPullRequestChange, GitCommitRef };
export type { GitPullRequestStatus, GitStatus };
export { GitStatusState, VersionControlChangeType, GitVersionType, PullRequestStatus };

export class AdoPullRequestError extends Error {
    constructor(message: string, public readonly cause?: unknown) {
        super(message);
        this.name = 'AdoPullRequestError';
    }
}

/** Thrown when a pull request lookup returns null/undefined. */
export class AdoPullRequestNotFoundError extends Error {
    constructor(pullRequestId: number) {
        super(`ADO pull request #${pullRequestId} not found`);
        this.name = 'AdoPullRequestNotFoundError';
    }
}

/**
 * Ergonomic wrapper around the SDK's `IGitApi` surface for common pull-request
 * operations: list, get, create, update, threads, and reviewers.
 */
export class AdoPullRequestsService {
    private gitApi: AdoGitApi | null = null;
    private buildApi: AdoBuildApi | null = null;
    private policyApi: AdoPolicyApi | null = null;

    constructor(private readonly connection: Pick<AdoConnection, 'getGitApi'> & Partial<Pick<AdoConnection, 'getBuildApi' | 'getPolicyApi'>>) {}

    // ── query ────────────────────────────────────────────────

    async listPullRequests(
        repositoryId: string,
        searchCriteria: GitPullRequestSearchCriteria,
        project?: string,
        top?: number,
        skip?: number,
    ): Promise<GitPullRequest[]> {
        const logger = getLogger();
        logger.info(LogCategory.ADO, `listPullRequests: repo=${repositoryId} project=${project ?? '(default)'} top=${top ?? '(all)'} skip=${skip ?? 0} criteria=${JSON.stringify(searchCriteria)}`);
        const api = await this.getGitApi();
        try {
            const result = await api.getPullRequests(repositoryId, searchCriteria, project, undefined, skip, top);
            const prs = result ?? [];
            logger.info(LogCategory.ADO, `listPullRequests: returned ${prs.length} PR(s) for repo=${repositoryId}`);
            return prs;
        } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            logger.error(LogCategory.ADO, `listPullRequests failed: repo=${repositoryId}: ${errMsg}`);
            throw new AdoPullRequestError(`Failed to list pull requests for repo ${repositoryId}`, err);
        }
    }

    async getPullRequestById(
        pullRequestId: number,
        project?: string,
    ): Promise<GitPullRequest> {
        const logger = getLogger();
        logger.info(LogCategory.ADO, `getPullRequestById: id=${pullRequestId} project=${project ?? '(default)'}`);
        const api = await this.getGitApi();
        try {
            const result = await api.getPullRequestById(pullRequestId, project);
            if (!result) {
                logger.warn(LogCategory.ADO, `getPullRequestById: PR #${pullRequestId} not found`);
                throw new AdoPullRequestNotFoundError(pullRequestId);
            }
            logger.info(LogCategory.ADO, `getPullRequestById: found PR #${pullRequestId} title="${result.title ?? ''}"`);
            return result;
        } catch (err) {
            if (err instanceof AdoPullRequestNotFoundError) { throw err; }
            const errMsg = err instanceof Error ? err.message : String(err);
            logger.error(LogCategory.ADO, `getPullRequestById failed: id=${pullRequestId}: ${errMsg}`);
            throw new AdoPullRequestError(`Failed to get pull request ${pullRequestId}`, err);
        }
    }

    // ── mutations ────────────────────────────────────────────

    /**
     * Create a new pull request.
     * `sourceRefName` and `targetRefName` must be full ref paths (e.g. `refs/heads/my-branch`).
     */
    async createPullRequest(
        repositoryId: string,
        pr: Pick<GitPullRequest, 'title' | 'description' | 'sourceRefName' | 'targetRefName' | 'isDraft'> & { reviewers?: GitPullRequest['reviewers'] },
        project?: string,
    ): Promise<GitPullRequest> {
        const logger = getLogger();
        logger.info(LogCategory.ADO, `createPullRequest: repo=${repositoryId} project=${project ?? '(default)'} "${pr.sourceRefName}" -> "${pr.targetRefName}" title="${pr.title ?? ''}"`);
        const api = await this.getGitApi();
        const payload: GitPullRequest = {
            title: pr.title,
            description: pr.description,
            sourceRefName: pr.sourceRefName,
            targetRefName: pr.targetRefName,
            reviewers: pr.reviewers,
            ...(pr.isDraft ? { isDraft: true } : {}),
        };
        try {
            const result = await api.createPullRequest(payload, repositoryId, project);
            logger.info(LogCategory.ADO, `createPullRequest: created PR #${result.pullRequestId ?? '?'} in repo=${repositoryId}`);
            return result;
        } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            logger.error(LogCategory.ADO, `createPullRequest failed: repo=${repositoryId}: ${errMsg}`);
            throw new AdoPullRequestError(`Failed to create pull request in repo ${repositoryId}`, err);
        }
    }

    async updatePullRequest(
        repositoryId: string,
        pullRequestId: number,
        update: Partial<Pick<GitPullRequest, 'title' | 'description' | 'status' | 'autoCompleteSetBy' | 'completionOptions' | 'mergeOptions'>>,
        project?: string,
    ): Promise<GitPullRequest> {
        const logger = getLogger();
        logger.info(LogCategory.ADO, `updatePullRequest: repo=${repositoryId} id=${pullRequestId} project=${project ?? '(default)'} fields=${Object.keys(update).join(',')}`);
        const api = await this.getGitApi();
        try {
            const result = await api.updatePullRequest(update as GitPullRequest, repositoryId, pullRequestId, project);
            logger.info(LogCategory.ADO, `updatePullRequest: updated PR #${pullRequestId} in repo=${repositoryId}`);
            return result;
        } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            logger.error(LogCategory.ADO, `updatePullRequest failed: repo=${repositoryId} id=${pullRequestId}: ${errMsg}`);
            throw new AdoPullRequestError(`Failed to update pull request ${pullRequestId}`, err);
        }
    }

    // ── review threads ───────────────────────────────────────

    async createThread(
        repositoryId: string,
        pullRequestId: number,
        thread: GitPullRequestCommentThread,
        project?: string,
    ): Promise<GitPullRequestCommentThread> {
        const logger = getLogger();
        logger.info(LogCategory.ADO, `createThread: repo=${repositoryId} PR #${pullRequestId} project=${project ?? '(default)'} comments=${thread.comments?.length ?? 0}`);
        const api = await this.getGitApi();
        try {
            const result = await api.createThread(thread, repositoryId, pullRequestId, project);
            logger.info(LogCategory.ADO, `createThread: created thread id=${result.id ?? '?'} on PR #${pullRequestId}`);
            return result;
        } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            logger.error(LogCategory.ADO, `createThread failed: repo=${repositoryId} PR #${pullRequestId}: ${errMsg}`);
            throw new AdoPullRequestError(`Failed to create thread on PR ${pullRequestId}`, err);
        }
    }

    async getThreads(
        repositoryId: string,
        pullRequestId: number,
        project?: string,
    ): Promise<GitPullRequestCommentThread[]> {
        const logger = getLogger();
        logger.info(LogCategory.ADO, `getThreads: repo=${repositoryId} PR #${pullRequestId} project=${project ?? '(default)'}`);
        const api = await this.getGitApi();
        try {
            const result = await api.getThreads(repositoryId, pullRequestId, project);
            const threads = result ?? [];
            logger.info(LogCategory.ADO, `getThreads: returned ${threads.length} thread(s) for PR #${pullRequestId}`);
            return threads;
        } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            logger.error(LogCategory.ADO, `getThreads failed: repo=${repositoryId} PR #${pullRequestId}: ${errMsg}`);
            throw new AdoPullRequestError(`Failed to get threads for PR ${pullRequestId}`, err);
        }
    }

    /** Change a thread's status (1 active, 2 fixed, ...) or other writable fields. */
    async updateThread(
        repositoryId: string,
        pullRequestId: number,
        threadId: number,
        update: GitPullRequestCommentThread,
        project?: string,
    ): Promise<GitPullRequestCommentThread> {
        const api = await this.getGitApi();
        try {
            return await api.updateThread(update, repositoryId, pullRequestId, threadId, project);
        } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            getLogger().error(LogCategory.ADO, `updateThread failed: repo=${repositoryId} PR #${pullRequestId} thread=${threadId}: ${errMsg}`);
            throw new AdoPullRequestError(`Failed to update thread ${threadId} on PR ${pullRequestId}`, err);
        }
    }

    /** Add a comment (a reply) to a thread. */
    async createComment(
        repositoryId: string,
        pullRequestId: number,
        threadId: number,
        comment: Comment,
        project?: string,
    ): Promise<Comment> {
        const api = await this.getGitApi();
        try {
            return await api.createComment(comment, repositoryId, pullRequestId, threadId, project);
        } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            getLogger().error(LogCategory.ADO, `createComment failed: repo=${repositoryId} PR #${pullRequestId} thread=${threadId}: ${errMsg}`);
            throw new AdoPullRequestError(`Failed to reply on thread ${threadId} of PR ${pullRequestId}`, err);
        }
    }

    /** Cast `reviewerId`'s vote (10 approve, 5, 0, -5 waiting for author, -10 reject). */
    async setReviewerVote(
        repositoryId: string,
        pullRequestId: number,
        reviewerId: string,
        vote: number,
        project?: string,
    ): Promise<IdentityRefWithVote> {
        const api = await this.getGitApi();
        try {
            return await api.createPullRequestReviewer({ vote } as IdentityRefWithVote, repositoryId, pullRequestId, reviewerId, project);
        } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            getLogger().error(LogCategory.ADO, `setReviewerVote failed: repo=${repositoryId} PR #${pullRequestId}: ${errMsg}`);
            throw new AdoPullRequestError(`Failed to vote on PR ${pullRequestId}`, err);
        }
    }

    /**
     * Mark a reviewer required or optional. ADO has no separate endpoint for
     * this: the reviewer PUT takes `isRequired`. `vote` repeats the reviewer's
     * current vote so the PUT never changes it.
     */
    async setReviewerRequired(
        repositoryId: string,
        pullRequestId: number,
        reviewerId: string,
        isRequired: boolean,
        vote: number,
        project?: string,
    ): Promise<IdentityRefWithVote> {
        const api = await this.getGitApi();
        try {
            return await api.createPullRequestReviewer({ vote, isRequired } as IdentityRefWithVote, repositoryId, pullRequestId, reviewerId, project);
        } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            getLogger().error(LogCategory.ADO, `setReviewerRequired failed: repo=${repositoryId} PR #${pullRequestId}: ${errMsg}`);
            throw new AdoPullRequestError(`Failed to update a reviewer on PR ${pullRequestId}`, err);
        }
    }

    // ── builds ───────────────────────────────────────────────

    /** A build's timeline (stages, jobs, tasks with their log ids). */
    async getBuildTimeline(buildId: number, project?: string): Promise<Timeline | null> {
        const api = await this.getBuildApi();
        // The SDK's `project` is required; the area client's project-less routes still resolve.
        return api.getBuildTimeline(project as string, buildId);
    }

    /** All lines of one build log. */
    async getBuildLogLines(buildId: number, logId: number, project?: string): Promise<string[]> {
        const api = await this.getBuildApi();
        return (await api.getBuildLogLines(project as string, buildId, logId)) ?? [];
    }

    // ── policies ─────────────────────────────────────────────

    /**
     * A pull request's branch policy evaluations (build validation, required
     * reviewers, status policies). `projectId` is the project's GUID, which the
     * PR's code review artifact id names. Best-effort: none on failure.
     */
    async getPolicyEvaluations(projectId: string, pullRequestId: number, project?: string, signal?: AbortSignal): Promise<PolicyEvaluationRecord[]> {
        signal?.throwIfAborted();
        if (!this.connection.getPolicyApi) return [];
        const logger = getLogger();
        try {
            this.policyApi ??= await this.connection.getPolicyApi();
            signal?.throwIfAborted();
            const artifactId = `vstfs:///CodeReview/CodeReviewId/${projectId}/${pullRequestId}`;
            const result = await this.policyApi.getPolicyEvaluations((project ?? projectId) as string, artifactId);
            return result ?? [];
        } catch (err) {
            signal?.throwIfAborted();
            logger.warn(
                LogCategory.ADO,
                `getPolicyEvaluations failed for PR #${pullRequestId}: ${err instanceof Error ? err.message : String(err)}`,
            );
            return [];
        }
    }

    // ── reviewers ────────────────────────────────────────────

    async addReviewers(
        repositoryId: string,
        pullRequestId: number,
        reviewers: IdentityRefWithVote[],
        project?: string,
    ): Promise<IdentityRefWithVote[]> {
        const logger = getLogger();
        logger.info(LogCategory.ADO, `addReviewers: repo=${repositoryId} PR #${pullRequestId} project=${project ?? '(default)'} count=${reviewers.length}`);
        const api = await this.getGitApi();
        try {
            const result = await api.createPullRequestReviewers(reviewers, repositoryId, pullRequestId, project);
            const added = result ?? [];
            logger.info(LogCategory.ADO, `addReviewers: added ${added.length} reviewer(s) to PR #${pullRequestId}`);
            return added;
        } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            logger.error(LogCategory.ADO, `addReviewers failed: repo=${repositoryId} PR #${pullRequestId}: ${errMsg}`);
            throw new AdoPullRequestError(`Failed to add reviewers to PR ${pullRequestId}`, err);
        }
    }

    async getReviewers(
        repositoryId: string,
        pullRequestId: number,
        project?: string,
    ): Promise<IdentityRefWithVote[]> {
        const logger = getLogger();
        logger.info(LogCategory.ADO, `getReviewers: repo=${repositoryId} PR #${pullRequestId} project=${project ?? '(default)'}`);
        const api = await this.getGitApi();
        try {
            const result = await api.getPullRequestReviewers(repositoryId, pullRequestId, project);
            const reviewers = result ?? [];
            logger.info(LogCategory.ADO, `getReviewers: returned ${reviewers.length} reviewer(s) for PR #${pullRequestId}`);
            return reviewers;
        } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            logger.error(LogCategory.ADO, `getReviewers failed: repo=${repositoryId} PR #${pullRequestId}: ${errMsg}`);
            throw new AdoPullRequestError(`Failed to get reviewers for PR ${pullRequestId}`, err);
        }
    }

    // ── iterations & file content ───────────────────────────

    async getPullRequestIterations(
        repositoryId: string,
        pullRequestId: number,
        project?: string,
        strict = false,
        signal?: AbortSignal,
    ): Promise<GitPullRequestIteration[]> {
        signal?.throwIfAborted();
        const api = await this.getGitApi();
        signal?.throwIfAborted();
        try {
            getLogger().info(
                LogCategory.ADO,
                `Getting iterations for PR ${pullRequestId} in repo ${repositoryId}`,
            );
            const result = await api.getPullRequestIterations(
                repositoryId,
                pullRequestId,
                project,
                false,
            );
            if (strict && result == null) throw new Error('PR iterations are unavailable');
            return result ?? [];
        } catch (error) {
            signal?.throwIfAborted();
            if (strict) throw error;
            throw new AdoPullRequestError(
                `Failed to get iterations for PR ${pullRequestId}: ${error}`,
            );
        }
    }

    async getPullRequestIterationChanges(
        repositoryId: string,
        pullRequestId: number,
        iterationId: number,
        project?: string,
        top?: number,
        skip?: number,
    ): Promise<GitPullRequestIterationChanges> {
        const api = await this.getGitApi();
        try {
            getLogger().info(
                LogCategory.ADO,
                `Getting iteration changes for PR ${pullRequestId}, iteration ${iterationId}`,
            );
            const result = await api.getPullRequestIterationChanges(
                repositoryId,
                pullRequestId,
                iterationId,
                project,
                top,
                skip,
            );
            return result ?? { changeEntries: [] };
        } catch (error) {
            throw new AdoPullRequestError(
                `Failed to get iteration changes for PR ${pullRequestId}, iteration ${iterationId}: ${error}`,
            );
        }
    }

    /** Read the exact branch tip rather than a cached PR merge-preview commit. */
    async getRefTip(repositoryId: string, ref: string, project?: string): Promise<string> {
        const api = await this.getGitApi();
        const refs = await api.getRefs(repositoryId, project, ref.replace(/^refs\//, ''));
        const tip = refs.find(candidate => candidate.name === ref)?.objectId;
        if (!tip) throw new AdoPullRequestError('PR branch tip is unavailable');
        return tip;
    }

    async getPullRequestCommits(
        repositoryId: string,
        pullRequestId: number,
        project?: string,
    ): Promise<GitCommitRef[]> {
        const api = await this.getGitApi();
        const logger = getLogger();
        try {
            logger.info(
                LogCategory.ADO,
                `getPullRequestCommits: repo=${repositoryId} PR #${pullRequestId} project=${project ?? '(default)'}`,
            );
            const result = await api.getPullRequestCommits(repositoryId, pullRequestId, project);
            // ADO returns a PagedList<GitCommitRef>; it's array-shaped at runtime.
            const commits = (result as unknown as GitCommitRef[] | undefined) ?? [];
            logger.info(
                LogCategory.ADO,
                `getPullRequestCommits: returned ${commits.length} commit(s) for PR #${pullRequestId}`,
            );
            return commits;
        } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            logger.error(
                LogCategory.ADO,
                `getPullRequestCommits failed: repo=${repositoryId} PR #${pullRequestId}: ${errMsg}`,
            );
            throw new AdoPullRequestError(
                `Failed to get commits for PR ${pullRequestId}`,
                err,
            );
        }
    }

    /**
     * Fetch all per-PR statuses (e.g. build/CI statuses posted against the
     * pull request itself). Strict reads preserve transport errors; default reads
     * return an empty list on failure (best-effort).
     */
    async getPullRequestStatuses(
        repositoryId: string,
        pullRequestId: number,
        project?: string,
        strict = false,
        signal?: AbortSignal,
    ): Promise<GitPullRequestStatus[]> {
        signal?.throwIfAborted();
        const logger = getLogger();
        const api = await this.getGitApi();
        signal?.throwIfAborted();
        try {
            logger.info(
                LogCategory.ADO,
                `getPullRequestStatuses: repo=${repositoryId} PR #${pullRequestId} project=${project ?? '(default)'}`,
            );
            const result = await api.getPullRequestStatuses(repositoryId, pullRequestId, project);
            if (strict && result == null) throw new Error('PR statuses are unavailable');
            const statuses = (result as unknown as GitPullRequestStatus[] | undefined) ?? [];
            logger.info(
                LogCategory.ADO,
                `getPullRequestStatuses: returned ${statuses.length} status(es) for PR #${pullRequestId}`,
            );
            return statuses;
        } catch (err) {
            signal?.throwIfAborted();
            if (strict) throw err;
            const errMsg = err instanceof Error ? err.message : String(err);
            logger.warn(
                LogCategory.ADO,
                `getPullRequestStatuses failed: repo=${repositoryId} PR #${pullRequestId}: ${errMsg}`,
            );
            return [];
        }
    }

    /**
     * Fetch per-commit statuses for a given commit SHA (latest run per
     * context). Strict reads paginate to completion and preserve transport errors;
     * default reads return one page or an empty list on failure (best-effort).
     */
    async getCommitStatuses(
        repositoryId: string,
        commitId: string,
        project?: string,
        strict = false,
        signal?: AbortSignal,
    ): Promise<GitStatus[]> {
        signal?.throwIfAborted();
        const logger = getLogger();
        const api = await this.getGitApi();
        signal?.throwIfAborted();
        try {
            logger.info(
                LogCategory.ADO,
                `getCommitStatuses: repo=${repositoryId} commit=${commitId} project=${project ?? '(default)'}`,
            );
            const statuses: GitStatus[] = [];
            const pageSize = 1000;
            do {
                signal?.throwIfAborted();
                const result = await api.getStatuses(
                    commitId, repositoryId, project,
                    strict ? pageSize : undefined, strict ? statuses.length : undefined, true,
                );
                signal?.throwIfAborted();
                if (strict && result == null) throw new Error('Commit statuses are unavailable');
                statuses.push(...(result ?? []));
                if (!strict || !result || result.length < pageSize) break;
            } while (true);
            logger.info(
                LogCategory.ADO,
                `getCommitStatuses: returned ${statuses.length} status(es) for commit ${commitId}`,
            );
            return statuses;
        } catch (err) {
            signal?.throwIfAborted();
            if (strict) throw err;
            const errMsg = err instanceof Error ? err.message : String(err);
            logger.warn(
                LogCategory.ADO,
                `getCommitStatuses failed: repo=${repositoryId} commit=${commitId}: ${errMsg}`,
            );
            return [];
        }
    }

    async getFileContent(
        repositoryId: string,
        filePath: string,
        commitId: string,
        project?: string,
        strict = false,
    ): Promise<string> {
        const api = await this.getGitApi();
        try {
            getLogger().info(
                LogCategory.ADO,
                `Getting file content for ${filePath} at commit ${commitId}`,
            );
            const versionDescriptor: GitVersionDescriptor = {
                version: commitId,
                versionType: GitVersionType.Commit,
            };
            const stream = await api.getItemText(
                repositoryId,
                filePath,
                project,
                undefined,           // scopePath
                undefined,           // recursionLevel
                false,               // includeContentMetadata
                false,               // latestProcessedChange
                false,               // download
                versionDescriptor,
            );
            if (!stream) {
                if (strict) throw new Error('ADO returned no file content stream');
                return '';
            }
            const chunks: string[] = [];
            await new Promise<void>((resolve, reject) => {
                stream.on('data', (chunk: Buffer | string) => {
                    chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
                });
                stream.on('end', resolve);
                stream.on('error', reject);
            });
            return chunks.join('');
        } catch (error) {
            if (strict) throw error;
            // File may not exist at this commit (Add/Delete cases) — return empty string.
            getLogger().info(
                LogCategory.ADO,
                `File ${filePath} not found at commit ${commitId}: ${error}`,
            );
            return '';
        }
    }

    /** Raw bytes of a file at a commit; rejects when it does not exist. */
    async getFileBytes(repositoryId: string, filePath: string, commitId: string, project?: string): Promise<Buffer> {
        const api = await this.getGitApi();
        const stream = await api.getItemContent(
            repositoryId,
            filePath,
            project,
            undefined, undefined, false, false, false,
            { version: commitId, versionType: GitVersionType.Commit },
        );
        if (!stream) throw new Error('ADO returned no file content stream');
        const chunks: Buffer[] = [];
        await new Promise<void>((resolve, reject) => {
            stream.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
            stream.on('end', resolve);
            stream.on('error', reject);
        });
        return Buffer.concat(chunks);
    }

    // ── internals ────────────────────────────────────────────

    private async getBuildApi(): Promise<AdoBuildApi> {
        if (this.buildApi) { return this.buildApi; }
        if (!this.connection.getBuildApi) {
            throw new AdoPullRequestError('Azure Pipelines logs are not available on this connection');
        }
        this.buildApi = await this.connection.getBuildApi();
        return this.buildApi;
    }

    private async getGitApi(): Promise<AdoGitApi> {
        if (this.gitApi) { return this.gitApi; }
        const logger = getLogger();
        try {
            this.gitApi = await this.connection.getGitApi();
            logger.info(LogCategory.ADO, 'getGitApi: Git API client initialized');
            return this.gitApi;
        } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            logger.error(LogCategory.ADO, `getGitApi: failed to initialize Git API client: ${errMsg}`);
            throw new AdoPullRequestError('Failed to get Git API client', err);
        }
    }
}
