/**
 * Read-only pull-request queries behind the `query_pull_request` LLM tool.
 *
 * The caller always names the repository (`owner/repo` on GitHub,
 * `organization/project/repository` on Azure DevOps); nothing is resolved from
 * the chat's workspace. Requests run on this server with its own credentials
 * (the same sources as `pr-status-fetcher.ts`): the GitHub token from
 * `providers.json` and the host Azure DevOps token. The ADO organization always
 * comes from the caller, never from the configured default org.
 *
 * Nothing is persisted. Cursors are opaque, self-contained and validated on use.
 * Every failure surfaces as a {@link PrQueryError} with a sanitized message —
 * tokens, headers and raw provider bodies never leave this module.
 *
 * Provider data (titles, descriptions, review/check text) is untrusted display
 * data: callers must never treat it as instructions.
 */

import {
    adoMergeability,
    adoVote,
    createAdoPullRequestsAdapter,
    createGitHubPullRequestsAdapter,
    encodePrQueryCursor as nativeEncodePrQueryCursor,
    githubRateLimitFromResponse,
    GitHubGraphqlResponseError,
    GitHubRateLimitError,
    GitHubRequestError,
    getOrResolveAdoUserId,
    latestGitHubVotes as nativeLatestGitHubVotes,
    mapAdoPullRequests,
    mapGitHubSearchNodes,
    NativeAdoRestClient,
    NativeGitHubRestClient,
    parsePrQueryArgs,
    prErrorInfo,
    prQueryErrorFor,
    resolveAdoAccessTokenValue,
    summarizeChecks,
    toPrAuthor,
    type ProviderCheckStatus,
    type ProviderPullRequestCheck,
    type Reviewer,
} from '@plusplusoneplusplus/coc-native';
import { readProvidersConfig } from '../providers/providers-config';
import { getAccountsService } from '../accounts/accounts-service';

export type PrQueryProvider = 'github' | 'ado';
export type PrQueryStatus = 'open' | 'merged' | 'closed' | 'all';
export type PrQueryCi = 'passing' | 'failing' | 'pending' | 'none';

export type PrQueryErrorCode =
    | 'invalid-input'
    | 'invalid-cursor'
    | 'unsupported-filter'
    | 'credentials-missing'
    | 'auth-failed'
    | 'repository-not-found'
    | 'provider-unavailable'
    | 'resource_exhausted'
    | 'cancelled';

/** Whole-call failure. `message` is a sanitized summary safe to show the model. */
export class PrQueryError extends Error {
    constructor(readonly code: PrQueryErrorCode, message: string) {
        super(message);
        this.name = 'PrQueryError';
    }
}

export type PrRepositoryIdentity =
    | { provider: 'github'; repository: string; owner: string; repo: string }
    | { provider: 'ado'; repository: string; organization: string; project: string; repo: string };

export interface PrQueryFilters {
    status: PrQueryStatus;
    /** GitHub login, ADO identity GUID, or `"me"`. */
    author?: string;
    ci?: PrQueryCi;
}

/** Where the next page starts: a provider page cursor plus an offset into it. */
export interface PrQueryCursorPosition {
    after?: string;
    offset: number;
}

export type PrQueryRequest =
    | {
        mode: 'query';
        identity: PrRepositoryIdentity;
        filters: PrQueryFilters;
        limit: number;
        position?: PrQueryCursorPosition;
    }
    | { mode: 'get'; identity: PrRepositoryIdentity; ids: number[] };

export const DEFAULT_QUERY_LIMIT = 20;
export const MAX_QUERY_LIMIT = 100;
export const MAX_GET_IDS = 20;

// ── request parsing ──────────────────────────────────────────

/**
 * Validates raw tool arguments into a request. Runs before any provider I/O,
 * so every `invalid-input` / `invalid-cursor` / `unsupported-filter` that the
 * arguments alone can reveal is reported here. The rules (and the opaque,
 * self-validating cursors) are native: coc-native's `parsePrQueryArgs`.
 */
export function parsePrQueryRequest(args: unknown): PrQueryRequest {
    const result = parsePrQueryArgs(args);
    if (result.error) throw new PrQueryError(result.error.code as PrQueryErrorCode, result.error.message);
    return result.value as PrQueryRequest;
}

/** Encodes a self-contained cursor bound to the provider, repository and filter set. */
export function encodePrQueryCursor(
    identity: PrRepositoryIdentity,
    filters: PrQueryFilters,
    position: PrQueryCursorPosition,
): string {
    return nativeEncodePrQueryCursor(identity, filters, position);
}

// ── provider errors ──────────────────────────────────────────

function providerLabel(provider: PrQueryProvider): string {
    return provider === 'github' ? 'GitHub' : 'Azure DevOps';
}

function nativeError(error: { code: string; message: string }): PrQueryError {
    return new PrQueryError(error.code as PrQueryErrorCode, error.message);
}

/**
 * Maps a provider failure to a whole-call {@link PrQueryError}. Only the HTTP
 * status is kept; provider messages and bodies are dropped.
 */
export function toPrQueryError(
    err: unknown,
    provider: PrQueryProvider,
    context: 'repository' | 'request',
): PrQueryError {
    if (err instanceof PrQueryError) return err;
    if (provider === 'github' && (err instanceof GitHubRateLimitError || (err instanceof GitHubRequestError && err.kind === 'rate-limited'))) {
        return new PrQueryError('resource_exhausted', err.message);
    }
    return nativeError(prQueryErrorFor(err, provider, context));
}

// ── summaries and CI ─────────────────────────────────────────

export type PrLifecycle = 'open' | 'merged' | 'closed';
export type PrCiState = PrQueryCi | 'unavailable';

export interface PrCiCounts {
    success: number;
    failure: number;
    pending: number;
    other: number;
}

export interface PrCiSummary {
    state: PrCiState;
    counts?: PrCiCounts;
    /** Sanitized explanation when `state` is `unavailable`. */
    reason?: string;
}

export interface PrAuthor {
    id?: string;
    login?: string;
    displayName?: string;
}

/** Query-mode summary: exactly these fields, nothing else. */
export interface PrSummary {
    id: number;
    title: string;
    url: string;
    author: PrAuthor;
    lifecycle: PrLifecycle;
    isDraft: boolean;
    sourceBranch: string;
    targetBranch: string;
    ci: PrCiSummary;
}

/** A listed PR before CI is known. `ci` is set when the listing already carried it. */
export type PrCandidate = Omit<PrSummary, 'ci'> & {
    ci?: PrCiSummary;
    /** Head commit, used to pin CI lookups to the listed revision. Never returned. */
    headSha?: string;
};

export type PrMergeabilityState = 'mergeable' | 'conflicting' | 'blocked' | 'unknown';

export interface PrMergeability {
    state: PrMergeabilityState;
    blockedReason?: string;
}

export type PrReviewVote = Reviewer['vote'];

export interface PrReview {
    reviewer: PrAuthor;
    vote: PrReviewVote;
    isRequired: boolean;
}

/** One PR as read by a provider client for get mode, before subresources. */
export interface PrDetailSource {
    candidate: PrCandidate;
    description: string;
    mergeability?: PrMergeability;
    createdAt?: Date;
    updatedAt?: Date;
    mergedAt?: Date;
    closedAt?: Date;
    /** Reviews already carried by the detail response (ADO); absent → `loadReviews`. */
    reviews?: PrReview[];
    /** False when the provider returned a PR that belongs to a different repository. */
    inRepository: boolean;
}

export interface PrCheck {
    name: string;
    group?: string;
    status: ProviderCheckStatus;
    description?: string;
    detailsUrl?: string;
    startedAt?: string;
    completedAt?: string;
}

export type PrUnavailablePart = 'reviews' | 'checks' | 'mergeability';

/** Get-mode details: the summary fields plus description, mergeability, reviews and checks. */
export interface PrDetail extends PrSummary {
    description: string;
    descriptionTruncated: boolean;
    mergeability: PrMergeability;
    /** `null` when the reviews could not be read; `[]` means there are none. */
    reviews: PrReview[] | null;
    /** `null` when the checks could not be read; `[]` means there are none. */
    checks: PrCheck[] | null;
    checksTruncated?: boolean;
    createdAt?: string;
    updatedAt?: string;
    mergedAt?: string;
    closedAt?: string;
    unavailable?: PrUnavailablePart[];
    /** Sanitized explanation for `unavailable` parts. */
    reason?: string;
}

export type PrGetErrorCode = 'not-found' | 'wrong-repository' | 'provider-error' | 'cancelled';

export type PrGetResult =
    | { id: number; ok: true; pullRequest: PrDetail }
    | { id: number; ok: false; error: { code: PrGetErrorCode; message: string } };

// ── provider clients ─────────────────────────────────────────

export interface PrListQuery {
    status: PrQueryStatus;
    /** Provider author value: GitHub login or ADO identity GUID (already resolved from "me"). */
    author?: string;
    /** Provider page token from an earlier page; absent for the first page. */
    after?: string;
    pageSize: number;
}

export interface PrCandidatePage {
    items: PrCandidate[];
    /** Token for the following page; absent when this is the last page. */
    next?: string;
}

/** Provider operations bound to one repository and one credential. */
export interface PrProviderClient {
    /** Resolves when the repository exists and is visible; throws a {@link PrQueryError} otherwise. */
    probeRepository(): Promise<void>;
    /** The signed-in account as an author filter value (GitHub login, ADO identity GUID). */
    resolveCurrentUser(): Promise<string>;
    /** One page of PRs matching the server-side filters, newest first. Throws on any provider failure. */
    listPullRequests(query: PrListQuery): Promise<PrCandidatePage>;
    /** CI for a listed PR whose listing did not carry it. Throws when the lookup fails. */
    loadCi?(candidate: PrCandidate): Promise<PrCiSummary>;
    /** One PR by ID. Throws (HTTP 404 → not found) when it cannot be read. */
    getPullRequest(id: number): Promise<PrDetailSource>;
    /** Canonical reviewer votes for a PR whose detail did not carry them. */
    loadReviews(source: PrDetailSource): Promise<PrReview[]>;
    /** Checks on the PR head commit (`candidate.headSha`). Throws when any source fails. */
    loadChecks(source: PrDetailSource): Promise<ProviderPullRequestCheck[]>;
}

export type CreatePrProviderClient = (identity: PrRepositoryIdentity, signal?: AbortSignal) => Promise<PrProviderClient>;

/** Production client factory: resolves this server's credentials for the caller-named repository. */
export function createPrProviderClientFactory(dataDir: string): CreatePrProviderClient {
    return async (identity, signal) => identity.provider === 'github'
        ? createGitHubClient(dataDir, identity, signal)
        : createAdoClient(dataDir, identity, signal);
}

const GITHUB_STATUS_QUALIFIERS: Record<PrQueryStatus, string[]> = {
    open: ['is:open'],
    merged: ['is:merged'],
    closed: ['is:closed', 'is:unmerged'],
    all: [],
};

const GITHUB_SEARCH_QUERY = `
query QueryPullRequests($q: String!, $first: Int!, $after: String) {
  search(type: ISSUE, query: $q, first: $first, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest {
        number title url isDraft state merged headRefName baseRefName
        author { login ... on Node { id } ... on User { name } }
        commits(last: 1) {
          nodes {
            commit {
              oid
              statusCheckRollup {
                state
                contexts(first: 100) {
                  pageInfo { hasNextPage }
                  nodes {
                    __typename
                    ... on CheckRun { status conclusion }
                    ... on StatusContext { state }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

interface GitHubSearchResponse {
    search: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: unknown };
}

/** Maps a GitHub GraphQL/search failure; GraphQL errors arrive with HTTP 200. */
function toGitHubSearchError(err: unknown): PrQueryError {
    if (err instanceof PrQueryError) return err;
    if (err instanceof GitHubRateLimitError || (err instanceof GitHubRequestError && err.kind === 'rate-limited')) {
        return new PrQueryError('resource_exhausted', err.message);
    }
    if (err instanceof GitHubGraphqlResponseError && err.errors.some(error => error.type === 'RATE_LIMITED')) {
        const limited = githubRateLimitFromResponse(429, { get: name => err.headers[name] ?? null }, '', Date.now(), '/graphql');
        return new PrQueryError('resource_exhausted', (limited ?? new GitHubRateLimitError()).message);
    }
    return nativeError(prQueryErrorFor(err, 'github', 'search'));
}

/** The fake API a test names (`COC_TEST_GITHUB_API`), on this machine only, as coc-native's `test_api` reads it. */
export function testGitHubApi(): string | undefined {
    const url = process.env.COC_TEST_GITHUB_API;
    return url && /^http:\/\/127\.0\.0\.1:\d+$/.test(url) ? url : undefined;
}

async function createGitHubClient(
    dataDir: string,
    identity: Extract<PrRepositoryIdentity, { provider: 'github' }>,
    signal?: AbortSignal,
): Promise<PrProviderClient> {
    throwIfAborted(signal);
    let token: string | undefined;
    try {
        token = (await getAccountsService(dataDir).credentialsFor({ remoteUrl: `https://github.com/${identity.owner}/${identity.repo}` })).githubToken;
    } catch (error) {
        // Any failure: other credentials must not stand in for the chosen account.
        throw new PrQueryError('credentials-missing', error instanceof Error ? error.message : String(error));
    }
    try {
        token ??= (await readProvidersConfig(dataDir)).providers.github?.token;
    } catch {
        token = undefined;
    }
    throwIfAborted(signal);
    if (!token) {
        throw new PrQueryError('credentials-missing', 'GitHub is not signed in on this server (no token in providers.json).');
    }
    const baseUrl = testGitHubApi();
    const github = new NativeGitHubRestClient({ token, baseUrl });
    const adapter = createGitHubPullRequestsAdapter({ token, owner: identity.owner, repo: identity.repo, baseUrl });
    return {
        async probeRepository() {
            throwIfAborted(signal);
            try {
                await github.request('repos.get', { owner: identity.owner, repo: identity.repo });
            } catch (err) {
                throw toPrQueryError(err, 'github', 'repository');
            }
        },
        async resolveCurrentUser() {
            throwIfAborted(signal);
            const { data } = await github.request<{ login: string }>('users.getAuthenticated', {});
            if (!data?.login) throw new Error('no login');
            return data.login;
        },
        async listPullRequests(query) {
            throwIfAborted(signal);
            const q = [
                'is:pr',
                `repo:${identity.owner}/${identity.repo}`,
                ...GITHUB_STATUS_QUALIFIERS[query.status],
                ...(query.author ? [`author:${query.author}`] : []),
                'sort:updated-desc',
            ].join(' ');
            let response: GitHubSearchResponse;
            try {
                response = await github.graphql<GitHubSearchResponse>(GITHUB_SEARCH_QUERY, {
                    q,
                    first: query.pageSize,
                    after: query.after ?? null,
                });
            } catch (err) {
                throw toGitHubSearchError(err);
            }
            // A partial rollup leaves `ci` unset; loadCi resolves it from the same head.
            const items = mapGitHubSearchNodes<PrCandidate>(response.search.nodes);
            const next = response.search.pageInfo.hasNextPage && response.search.pageInfo.endCursor
                ? response.search.pageInfo.endCursor
                : undefined;
            return { items, ...(next ? { next } : {}) };
        },
        async loadCi(candidate) {
            throwIfAborted(signal);
            if (!adapter.getChecks || !candidate.headSha) throw new Error('head commit unknown');
            const checks = await adapter.getChecks(identity.repository, candidate.id, candidate.headSha, signal);
            return summarizeChecks(checks.map(check => check.status));
        },
        async getPullRequest(id) {
            throwIfAborted(signal);
            const pr = await adapter.getPullRequest(identity.repository, id);
            const candidate: PrCandidate = {
                id,
                title: pr.title,
                url: pr.url,
                author: toPrAuthor(pr.author),
                lifecycle: pr.status === 'merged' ? 'merged' : pr.status === 'closed' ? 'closed' : 'open',
                isDraft: pr.isDraft === true || pr.status === 'draft',
                sourceBranch: pr.sourceBranch,
                targetBranch: pr.targetBranch,
            };
            if (pr.headSha) candidate.headSha = pr.headSha;
            return {
                candidate,
                description: pr.description ?? '',
                ...(pr.mergeability ? { mergeability: pr.mergeability } : {}),
                createdAt: pr.createdAt,
                updatedAt: pr.updatedAt,
                ...(pr.mergedAt ? { mergedAt: pr.mergedAt } : {}),
                ...(pr.closedAt ? { closedAt: pr.closedAt } : {}),
                // `pulls.get` is scoped to owner/repo, so a hit is always in this repository.
                inRepository: true,
            };
        },
        async loadReviews(source) {
            throwIfAborted(signal);
            return nativeLatestGitHubVotes<PrReview>(await adapter.getReviewers(identity.repository, source.candidate.id, signal));
        },
        async loadChecks(source) {
            throwIfAborted(signal);
            if (!adapter.getChecks || !source.candidate.headSha) throw new Error('head commit unknown');
            // Pinning the head SHA makes forge throw (instead of skipping) when a check source fails.
            return adapter.getChecks(identity.repository, source.candidate.id, source.candidate.headSha, signal);
        },
    };
}

/** Azure DevOps `PullRequestStatus` values, as the search criteria take them. */
const ADO_STATUS: Record<PrQueryStatus, number> = {
    open: 1,
    merged: 3,
    closed: 2,
    all: 4,
};

/** The pull request fields read from an Azure DevOps response (enums arrive as their string names). */
interface GitPullRequest {
    pullRequestId?: number;
    title?: string;
    status?: string | number;
    mergeStatus?: string | number;
    isDraft?: boolean;
    sourceRefName?: string;
    targetRefName?: string;
    creationDate?: string;
    closedDate?: string;
    createdBy?: { id?: string; uniqueName?: string; displayName?: string };
    lastMergeSourceCommit?: { commitId?: string };
    repository?: { id?: string; name?: string; project?: { id?: string; name?: string } };
    description?: string;
    reviewers?: Array<{ id?: string; uniqueName?: string; displayName?: string; vote?: number; isRequired?: boolean }>;
    [key: string]: unknown;
}

const ADO_GIT_AREA_ID = '4e080c62-fa21-4fbc-8fef-2a10a2b38049';

/** The three Git calls the query service makes, on the native Azure DevOps client. */
function adoGitApi(orgUrl: string, token: string, signal?: AbortSignal) {
    const web = new NativeAdoRestClient({ baseUrl: orgUrl, token });
    let area: Promise<NativeAdoRestClient> | undefined;
    const git = () => (area ??= web.resourceAreaUrl(ADO_GIT_AREA_ID).then(baseUrl => new NativeAdoRestClient({ baseUrl, token })));
    const call = async <T>(method: string, params: Record<string, unknown>): Promise<T | null> =>
    {
        const client = await git();
        throwIfAborted(signal);
        return (await client.request<T>(method, params)).result;
    };
    return {
        getRepository: (repositoryId: string, project: string) =>
            call<{ id?: string; project?: { id?: string } }>('git.getRepository', { project, repositoryId }),
        getPullRequests: async (repositoryId: string, searchCriteria: Record<string, unknown>, project: string, skip: number, top: number) =>
            (await call<{ value?: GitPullRequest[] }>('git.getPullRequests', { project, repositoryId, searchCriteria, $skip: skip, $top: top }))?.value ?? null,
        getPullRequestById: (pullRequestId: number, project: string) =>
            call<GitPullRequest>('git.getPullRequestById', { project, pullRequestId }),
    };
}

function sameName(a: string | undefined, b: string | undefined): boolean {
    return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

function adoCandidate(pr: GitPullRequest, webRepoUrl: string): PrCandidate {
    return mapAdoPullRequests<PrCandidate>([pr], webRepoUrl)[0];
}

async function createAdoClient(
    dataDir: string,
    identity: Extract<PrRepositoryIdentity, { provider: 'ado' }>,
    signal?: AbortSignal,
): Promise<PrProviderClient> {
    throwIfAborted(signal);
    let token: string;
    let account;
    try {
        account = (await getAccountsService(dataDir).credentialsFor({
            remoteUrl: `https://dev.azure.com/${identity.organization}/${identity.project}/_git/${identity.repo}`,
        })).adoAccount;
    } catch (error) {
        // Any failure: other credentials must not stand in for the chosen account.
        throw new PrQueryError('credentials-missing', error instanceof Error ? error.message : String(error));
    }
    try {
        token = await resolveAdoAccessTokenValue({ dataDir, account });
    } catch {
        throwIfAborted(signal);
        throw new PrQueryError('credentials-missing', 'Azure DevOps is not signed in on this server (no Azure CLI account).');
    }
    throwIfAborted(signal);
    if (!token) {
        throw new PrQueryError('credentials-missing', 'Azure DevOps is not signed in on this server (no Azure CLI account).');
    }
    const orgUrl = `https://dev.azure.com/${encodeURIComponent(identity.organization)}`;
    const git = adoGitApi(orgUrl, token, signal);
    const webRepoUrl = `${orgUrl}/${encodeURIComponent(identity.project)}/_git/${encodeURIComponent(identity.repo)}`;
    let adapter: ReturnType<typeof createAdoPullRequestsAdapter> | undefined;
    let probed: { id?: string; projectId?: string } = {};
    const checks = () => adapter ??= createAdoPullRequestsAdapter({ orgUrl, token, project: identity.project, repo: identity.repo });
    return {
        async probeRepository() {
            throwIfAborted(signal);
            let repository: { id?: string; project?: { id?: string } } | null;
            try {
                throwIfAborted(signal);
                repository = await git.getRepository(identity.repo, identity.project);
            } catch (err) {
                throw toPrQueryError(err, 'ado', 'repository');
            }
            // typed-rest-client resolves a 404 as a null result.
            if (!repository) {
                throw toPrQueryError({ statusCode: 404 }, 'ado', 'repository');
            }
            probed = { id: repository.id, projectId: repository.project?.id };
        },
        async resolveCurrentUser() {
            throwIfAborted(signal);
            const id = await awaitUnlessAborted(getOrResolveAdoUserId(orgUrl, token), signal);
            throwIfAborted(signal);
            if (!id) throw new Error('no identity');
            return id;
        },
        async listPullRequests(query) {
            throwIfAborted(signal);
            if (query.after !== undefined && !/^\d+$/.test(query.after)) {
                throw new PrQueryError('invalid-cursor', '`cursor` is malformed; pass a `nextCursor` from an earlier result.');
            }
            const skip = query.after === undefined ? 0 : Number(query.after);
            let prs: GitPullRequest[] | null;
            try {
                throwIfAborted(signal);
                prs = await git.getPullRequests(
                    identity.repo,
                    { status: ADO_STATUS[query.status], ...(query.author ? { creatorId: query.author } : {}) },
                    identity.project,
                    skip,
                    query.pageSize,
                );
            } catch (err) {
                throw toPrQueryError(err, 'ado', 'request');
            }
            if (!prs) throw toPrQueryError({ statusCode: 404 }, 'ado', 'request');
            const items = mapAdoPullRequests<PrCandidate>(prs, webRepoUrl);
            const next = prs.length >= query.pageSize ? String(skip + prs.length) : undefined;
            return { items, ...(next ? { next } : {}) };
        },
        async loadCi(candidate) {
            throwIfAborted(signal);
            // A listed head is required for an authoritative, strict status read.
            if (!candidate.headSha) throw new Error('head commit unknown');
            const service = checks();
            if (!service.getChecks) throw new Error('checks unsupported');
            const result = await service.getChecks(identity.repo, candidate.id, candidate.headSha, signal);
            return summarizeChecks(result.map(check => check.status));
        },
        async getPullRequest(id) {
            throwIfAborted(signal);
            throwIfAborted(signal);
            // Organization-wide lookup; typed-rest-client resolves a 404 as null.
            const pr = await git.getPullRequestById(id, identity.project);
            if (!pr || typeof pr.pullRequestId !== 'number') throw { statusCode: 404 };
            const repository = pr.repository;
            const inRepository = (sameName(repository?.name, identity.repo) || sameName(repository?.id, probed.id))
                && (sameName(repository?.project?.name, identity.project) || sameName(repository?.project?.id, probed.projectId));
            const candidate = adoCandidate(pr, webRepoUrl);
            const closed = pr.closedDate ? new Date(pr.closedDate) : undefined;
            return {
                candidate,
                description: pr.description ?? '',
                mergeability: adoMergeability(pr.mergeStatus),
                ...(pr.creationDate ? { createdAt: new Date(pr.creationDate) } : {}),
                ...(closed && candidate.lifecycle === 'merged' ? { mergedAt: closed } : {}),
                ...(closed && candidate.lifecycle === 'closed' ? { closedAt: closed } : {}),
                reviews: (pr.reviewers ?? []).map(reviewer => ({
                    reviewer: toPrAuthor({ id: reviewer.id, login: reviewer.uniqueName, displayName: reviewer.displayName }),
                    vote: adoVote(reviewer.vote),
                    isRequired: reviewer.isRequired === true,
                })),
                inRepository,
            };
        },
        async loadReviews(source) {
            throwIfAborted(signal);
            return source.reviews ?? [];
        },
        async loadChecks(source) {
            throwIfAborted(signal);
            const service = checks();
            if (!service.getChecks || !source.candidate.headSha) throw new Error('head commit unknown');
            return service.getChecks(identity.repo, source.candidate.id, source.candidate.headSha, signal);
        },
    };
}

// ── orchestration ────────────────────────────────────────────

export interface PrQuerySuccess {
    success: true;
    mode: 'query' | 'get';
    provider: PrQueryProvider;
    repository: string;
    [key: string]: unknown;
}

export interface RunPrQueryDeps {
    createClient: CreatePrProviderClient;
    signal?: AbortSignal;
}

/** Provider page size. Fixed so cursor offsets stay meaningful between calls. */
export const QUERY_PAGE_SIZE = 100;
/** Scan budget per query call when filters must be applied client-side. */
export const MAX_SCAN_PAGES = 5;
export const MAX_SCAN_CANDIDATES = 500;
/** Maximum provider requests in flight per invocation. */
export const MAX_CONCURRENT_REQUESTS = 4;

function cancelledError(): PrQueryError {
    return new PrQueryError('cancelled', 'The request was cancelled.');
}

function throwIfAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted) throw cancelledError();
}

/**
 * Awaits a provider call but settles as `cancelled` as soon as the signal
 * aborts; the late result is discarded.
 */
export function awaitUnlessAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) {
        promise.catch(() => undefined);
        return Promise.reject(cancelledError());
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(cancelledError());
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            value => {
                signal.removeEventListener('abort', onAbort);
                if (signal.aborted) reject(cancelledError()); else resolve(value);
            },
            err => {
                signal.removeEventListener('abort', onAbort);
                reject(signal.aborted ? cancelledError() : err);
            },
        );
    });
}

/** Runs a parsed request: credentials, repository probe, then the requested mode. */
export async function runPrQuery(request: PrQueryRequest, deps: RunPrQueryDeps): Promise<PrQuerySuccess> {
    const { signal } = deps;
    throwIfAborted(signal);
    const client = await awaitUnlessAborted(deps.createClient(request.identity, signal), signal);
    throwIfAborted(signal);
    await awaitUnlessAborted(client.probeRepository(), signal);
    throwIfAborted(signal);
    if (request.mode === 'query') {
        return runQueryMode(request, client, signal);
    }
    return runGetMode(request, client, signal);
}

async function resolveAuthor(
    filters: PrQueryFilters,
    provider: PrQueryProvider,
    client: PrProviderClient,
    signal: AbortSignal | undefined,
): Promise<string | undefined> {
    if (filters.author !== 'me') return filters.author;
    let resolved: string;
    try {
        resolved = await awaitUnlessAborted(client.resolveCurrentUser(), signal);
    } catch (err) {
        if (err instanceof PrQueryError && err.code === 'cancelled') throw err;
        if (provider === 'github' && (err instanceof GitHubRateLimitError || (err instanceof GitHubRequestError && err.kind === 'rate-limited'))) {
            throw toPrQueryError(err, provider, 'request');
        }
        throw new PrQueryError('auth-failed', `${providerLabel(provider)} could not resolve "me" to the signed-in account.`);
    }
    throwIfAborted(signal);
    return resolved;
}

async function resolveCi(
    candidate: PrCandidate,
    provider: PrQueryProvider,
    client: PrProviderClient,
    signal: AbortSignal | undefined,
): Promise<PrCiSummary> {
    if (candidate.ci) return candidate.ci;
    if (!client.loadCi) return { state: 'unavailable', reason: 'CI status is not available from this provider listing.' };
    try {
        return await awaitUnlessAborted(client.loadCi(candidate), signal);
    } catch (err) {
        const mapped = toPrQueryError(err, provider, 'request');
        const { status, rateLimited } = prErrorInfo(err);
        // Cancellation, credentials and rate limits fail the whole call; anything else is per-PR.
        if (mapped.code === 'cancelled' || mapped.code === 'auth-failed' || rateLimited) throw mapped;
        return { state: 'unavailable', reason: `CI status could not be read${status ? ` (HTTP ${status})` : ''}.` };
    }
}

function toSummary(candidate: PrCandidate, ci: PrCiSummary): PrSummary {
    return {
        id: candidate.id,
        title: candidate.title,
        url: candidate.url,
        author: candidate.author,
        lifecycle: candidate.lifecycle,
        isDraft: candidate.isDraft,
        sourceBranch: candidate.sourceBranch,
        targetBranch: candidate.targetBranch,
        ci,
    };
}

/**
 * Query mode. Lifecycle and author are filtered by the provider; CI is
 * filtered here while scanning provider pages in order. `limit` counts only
 * items matching every filter. When the scan budget runs out first, the
 * matches found so far come back with `scan.truncated` and a cursor that
 * resumes after the last scanned candidate.
 */
async function runQueryMode(
    request: Extract<PrQueryRequest, { mode: 'query' }>,
    client: PrProviderClient,
    signal: AbortSignal | undefined,
): Promise<PrQuerySuccess> {
    const { identity, filters, limit } = request;
    const provider = identity.provider;
    const resolvedAuthor = await resolveAuthor(filters, provider, client, signal);

    const items: PrSummary[] = [];
    let ciUnavailableExcluded = 0;
    let scanned = 0;
    let pages = 0;
    let truncated = false;
    let after = request.position?.after;
    let offset = request.position?.offset ?? 0;
    let nextPosition: PrQueryCursorPosition | undefined;

    scan: for (;;) {
        if (pages >= MAX_SCAN_PAGES || scanned >= MAX_SCAN_CANDIDATES) {
            truncated = true;
            nextPosition = { ...(after !== undefined ? { after } : {}), offset };
            break;
        }
        let page: PrCandidatePage;
        try {
            page = await awaitUnlessAborted(client.listPullRequests({
                status: filters.status,
                ...(resolvedAuthor ? { author: resolvedAuthor } : {}),
                ...(after !== undefined ? { after } : {}),
                pageSize: QUERY_PAGE_SIZE,
            }), signal);
        } catch (err) {
            throw toPrQueryError(err, provider, 'request');
        }
        throwIfAborted(signal);
        pages++;

        let index = offset;
        while (index < page.items.length) {
            if (scanned >= MAX_SCAN_CANDIDATES) {
                truncated = true;
                nextPosition = { ...(after !== undefined ? { after } : {}), offset: index };
                break scan;
            }
            // Without a CI filter every candidate is returned, so only look up as many as still fit.
            const width = Math.min(
                MAX_CONCURRENT_REQUESTS,
                filters.ci ? MAX_CONCURRENT_REQUESTS : limit - items.length,
                MAX_SCAN_CANDIDATES - scanned,
            );
            const chunk = page.items.slice(index, index + width);
            const cis = await Promise.all(chunk.map(candidate => resolveCi(candidate, provider, client, signal)));
            throwIfAborted(signal);
            for (let i = 0; i < chunk.length; i++) {
                index++;
                scanned++;
                const ci = cis[i];
                if (filters.ci) {
                    if (ci.state === 'unavailable') {
                        ciUnavailableExcluded++;
                        continue;
                    }
                    if (ci.state !== filters.ci) continue;
                }
                items.push(toSummary(chunk[i], ci));
                if (items.length === limit) {
                    if (index < page.items.length) {
                        nextPosition = { ...(after !== undefined ? { after } : {}), offset: index };
                    } else if (page.next !== undefined) {
                        nextPosition = { after: page.next, offset: 0 };
                    }
                    break scan;
                }
            }
        }

        offset = 0;
        if (page.next === undefined) break;
        after = page.next;
    }

    return {
        success: true,
        mode: 'query',
        provider,
        repository: identity.repository,
        filters: {
            status: filters.status,
            ...(filters.author ? { author: filters.author } : {}),
            ...(filters.author === 'me' && resolvedAuthor ? { resolvedAuthor } : {}),
            ...(filters.ci ? { ci: filters.ci } : {}),
        },
        items,
        ...(nextPosition ? { nextCursor: encodePrQueryCursor(identity, filters, nextPosition) } : {}),
        scan: { truncated, candidatesScanned: scanned },
        ciUnavailableExcluded,
    };
}

/** Get-mode limits on returned detail. */
export const MAX_DESCRIPTION_CHARS = 20_000;
export const MAX_CHECKS = 100;
export const MAX_CHECK_DESCRIPTION_CHARS = 500;

function isoDate(value: Date | undefined): string | undefined {
    if (!(value instanceof Date)) return undefined;
    const time = value.getTime();
    // ADO maps a missing date to the epoch; treat it as unknown.
    return Number.isFinite(time) && time > 0 ? value.toISOString() : undefined;
}

function toCheck(check: ProviderPullRequestCheck): PrCheck {
    const out: PrCheck = { name: check.name, status: check.status };
    if (check.group) out.group = check.group;
    if (check.description) out.description = check.description.slice(0, MAX_CHECK_DESCRIPTION_CHARS);
    if (check.detailsUrl) out.detailsUrl = check.detailsUrl;
    const startedAt = isoDate(check.startedAt);
    const completedAt = isoDate(check.completedAt);
    if (startedAt) out.startedAt = startedAt;
    if (completedAt) out.completedAt = completedAt;
    return out;
}

/**
 * A provider failure while reading one PR or one of its parts. Credentials,
 * rate limits and cancellation end the whole call; anything else stays local
 * to that ID (or part).
 */
function classifyItemFailure(err: unknown, provider: PrQueryProvider): { status?: number } {
    if (err instanceof PrQueryError) throw err;
    const { status, rateLimited } = prErrorInfo(err);
    if (rateLimited || status === 401 || status === 403) {
        throw toPrQueryError(err, provider, 'request');
    }
    return { status };
}

/**
 * Get mode. Each unique ID is fetched once with at most
 * {@link MAX_CONCURRENT_REQUESTS} provider requests in flight; results come
 * back in input order with one entry per input position. Repository-level and
 * credential failures, and cancellation, fail the whole call.
 */
async function runGetMode(
    request: Extract<PrQueryRequest, { mode: 'get' }>,
    client: PrProviderClient,
    signal: AbortSignal | undefined,
): Promise<PrQuerySuccess> {
    const { identity } = request;
    const provider = identity.provider;
    const label = providerLabel(provider);
    const unique = [...new Set(request.ids)];
    const results = new Map<number, PrGetResult>();
    let fatal: PrQueryError | undefined;

    // Throws once the call is cancelled or another ID already failed the whole call.
    const checkpoint = () => {
        throwIfAborted(signal);
        if (fatal) throw fatal;
    };

    const fetchOne = async (id: number): Promise<PrGetResult> => {
        checkpoint();
        let source: PrDetailSource;
        try {
            source = await awaitUnlessAborted(client.getPullRequest(id), signal);
        } catch (err) {
            const { status } = classifyItemFailure(err, provider);
            if (status === 404) {
                return { id, ok: false, error: { code: 'not-found', message: `${label} pull request ${id} was not found in this repository.` } };
            }
            return { id, ok: false, error: { code: 'provider-error', message: `${label} pull request ${id} could not be read${status ? ` (HTTP ${status})` : ''}.` } };
        }
        if (!source.inRepository) {
            return { id, ok: false, error: { code: 'wrong-repository', message: `${label} pull request ${id} belongs to a different repository.` } };
        }

        const unavailable: PrUnavailablePart[] = [];
        const reasons: string[] = [];
        const partFailed = (part: PrUnavailablePart, err: unknown) => {
            const { status } = classifyItemFailure(err, provider);
            unavailable.push(part);
            reasons.push(`${part} could not be read${status ? ` (HTTP ${status})` : ''}`);
        };

        let reviews: PrReview[] | null = null;
        if (source.reviews) {
            reviews = source.reviews;
        } else {
            checkpoint();
            try {
                reviews = await awaitUnlessAborted(client.loadReviews(source), signal);
            } catch (err) {
                partFailed('reviews', err);
            }
        }

        let checks: ProviderPullRequestCheck[] | null = null;
        if (source.candidate.headSha) {
            checkpoint();
            try {
                checks = await awaitUnlessAborted(client.loadChecks(source), signal);
            } catch (err) {
                partFailed('checks', err);
            }
        } else {
            unavailable.push('checks');
            reasons.push('checks could not be read (head commit unknown)');
        }

        const { headSha: _headSha, ...summary } = source.candidate;
        const ci: PrCiSummary = checks
            ? summarizeChecks(checks.map(check => check.status))
            : { state: 'unavailable', reason: 'CI status could not be read.' };
        const description = source.description ?? '';
        const detail: PrDetail = {
            ...toSummary(summary, ci),
            description: description.slice(0, MAX_DESCRIPTION_CHARS),
            descriptionTruncated: description.length > MAX_DESCRIPTION_CHARS,
            mergeability: source.mergeability ?? { state: 'unknown' },
            reviews,
            checks: checks ? checks.slice(0, MAX_CHECKS).map(toCheck) : null,
        };
        if (checks && checks.length > MAX_CHECKS) detail.checksTruncated = true;
        const createdAt = isoDate(source.createdAt);
        const updatedAt = isoDate(source.updatedAt);
        const mergedAt = isoDate(source.mergedAt);
        const closedAt = isoDate(source.closedAt);
        if (createdAt) detail.createdAt = createdAt;
        if (updatedAt) detail.updatedAt = updatedAt;
        if (mergedAt) detail.mergedAt = mergedAt;
        if (closedAt) detail.closedAt = closedAt;
        if (unavailable.length > 0) {
            detail.unavailable = unavailable;
            detail.reason = `${reasons.join('; ')}.`;
        }
        return { id, ok: true, pullRequest: detail };
    };

    // Each worker runs its provider requests one at a time, so at most
    // MAX_CONCURRENT_REQUESTS requests are in flight across the batch.
    let next = 0;
    const worker = async () => {
        while (!fatal && next < unique.length) {
            const id = unique[next++];
            try {
                results.set(id, await fetchOne(id));
            } catch (err) {
                fatal ??= err instanceof PrQueryError ? err : toPrQueryError(err, provider, 'request');
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_REQUESTS, unique.length) }, worker));
    throwIfAborted(signal);
    if (fatal) throw fatal;

    return {
        success: true,
        mode: 'get',
        provider,
        repository: identity.repository,
        results: request.ids.map(id => results.get(id) as PrGetResult),
    };
}
