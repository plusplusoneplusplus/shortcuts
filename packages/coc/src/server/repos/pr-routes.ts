/**
 * Pull request reads and writes behind PullRequestService ({@link PullRequestActions}):
 * lists and details (cached), diffs and file sides, threads, reviewers,
 * commits, checks, auto-merge, chat bindings, review progress and recently
 * opened pull requests. Uses ProviderFactory to resolve the adapter per repo.
 * There are no REST routes for these; the RPC service is the only surface.
 */

import { parsePullRequestUrl } from '../triggers/pr-status-fetcher';
import { RepoTreeService } from './tree-service';
import {
    ReviewProgressStore,
    validateReviewProgressInput,
} from './review-progress-store';
import {
    RecentOpenedPullRequestStore,
    validateRecentOpenedPullRequestInput,
} from './recent-opened-pr-store';
import { sortPullRequestsByCreatedDesc } from '@plusplusoneplusplus/coc-shared/coc';
import { ProviderFactory } from '@plusplusoneplusplus/coc-native';
import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-shared';
import { clearPrReadInflightForTests, readThroughPrCache } from './pr-read-cache';
import { createCache } from '../cache';
import type { AdoNoCredentialsSentinel } from '@plusplusoneplusplus/coc-native';
import { readProvidersConfig, type ProvidersFileConfig } from '../providers/providers-config';
import { execGitAsync, gitNetworkEnv, loadComparisonPatch } from '@plusplusoneplusplus/forge';
import { resolveWorkspaceExecutionContext } from '@plusplusoneplusplus/coc-core/platform';
import { AuthError, loadNativeGit, NativeAddonLoadError } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { PullRequestPreconditionError } from '@plusplusoneplusplus/coc-native';
import type {
    CheckLog, CommentThreadStatus, CreateReviewThreadInput, MergePullRequestInput, MergePullRequestResult, SubmitReviewInput, SubmittedReview,
} from '@plusplusoneplusplus/coc-native';
import type { IPullRequestsService, ProviderPullRequest, ProviderPullRequestAutoMerge, ProviderPullRequestCheck, ProviderPullRequestStatus } from '@plusplusoneplusplus/coc-native';
import {
    resolvePullRequestOriginStorageScope,
    resolvePullRequestStorageScope,
    type PullRequestStorageScope,
    type PullRequestStorageScopeInput,
} from './pr-origin-scope';
import { AccountNotSignedInError, pullRequestsServiceOptions } from '../accounts/accounts-service';
import type { RepoInfo } from './types';
import { loadPullRequestPatch } from './pr-patch';
import { createPrChatBindings } from './pr-chat-bindings';
import {
    loadPullRequestFileContent,
    PullRequestFileContentError,
} from '../git/pull-request-file-content';

// ============================================================================
// Helpers
// ============================================================================

/** Detect whether an error is an authentication/authorization failure. */
function isAuthError(err: unknown): boolean {
    if (err instanceof AuthError) {
        return ['LoginRequired', 'InteractionRequired', 'AccountMismatch', 'TokenExpired', 'RefreshDisabled', 'AccessDenied']
            .includes(err.code);
    }
    if (!(err instanceof Error)) return false;
    const msg = err.message.toLowerCase();
    return msg.includes('401') || msg.includes('403') || msg.includes('unauthorized') || msg.includes('forbidden');
}

/** Detect the no-ado-credentials sentinel from the provider factory. */
function isNoAdoCredentials(svc: unknown): svc is AdoNoCredentialsSentinel {
    return typeof svc === 'object' && svc !== null && (svc as AdoNoCredentialsSentinel).error === 'no-ado-credentials';
}

interface OriginPrRepoScope {
    workspaceId: string;
    repoId: string;
    repo: RepoInfo;
    storageScope: PullRequestStorageScope;
}

type OriginPrRepoScopeResult =
    | { ok: true; value: OriginPrRepoScope }
    | { ok: false; status: 400 | 404; message: string };

/**
 * Resolves the repo + storage scope from an explicit `workspaceId` (with an
 * optional `repoId` override), checking it maps to `originId`. Used by headless
 * callers such as the trigger CI-failure monitor that poll checks without a
 * request context. Remote-clone friendly: scope resolution flows through the
 * same `resolvePrStorageScopeForRoute` path the route uses.
 */
async function resolveOriginPrRepoScopeForWorkspace(
    workspaceId: string,
    repoIdOverride: string | undefined,
    originId: string,
    svc: RepoTreeService,
    processStore?: ProcessStore,
): Promise<OriginPrRepoScopeResult> {
    const repoId = repoIdOverride ?? workspaceId;
    const repo = await svc.resolveRepo(repoId);
    if (!repo) {
        return {
            ok: false,
            status: 404,
            message: `Repo ${repoId} not found`,
        };
    }

    const storageScope = await resolvePrStorageScopeForRoute(svc, processStore, repoId, workspaceId, repo);
    if (storageScope.storageOriginId !== originId) {
        return {
            ok: false,
            status: 400,
            message: `Workspace ${workspaceId} resolves to origin ${storageScope.storageOriginId}, not ${originId}`,
        };
    }

    return {
        ok: true,
        value: {
            workspaceId,
            repoId,
            repo,
            storageScope,
        },
    };
}

async function resolvePrStorageScopeForRoute(
    svc: RepoTreeService,
    store: ProcessStore | undefined,
    repoId: string,
    workspaceId: string,
    repo?: RepoInfo,
): Promise<PullRequestStorageScope> {
    const resolvedRepo = repo ?? await svc.resolveRepo(repoId);
    return resolvePullRequestStorageScope({
        workspaceId,
        repoId,
        remoteUrl: resolvedRepo?.remoteUrl,
        rootPath: resolvedRepo?.localPath,
        processStore: store,
    });
}

// ============================================================================
// PR list cache (in-memory, 60-min TTL)
// ============================================================================

const PR_LIST_TTL_MS = 60 * 60 * 1000;
const PR_LIST_FETCH_TOP = 100;
/** How long a list read waits for diff stats before answering without the rest. */
let PR_LIST_DIFF_STATS_WAIT_MS = 1_500;
/** PRs whose diffs are read at once (an Azure DevOps diff is itself many reads). */
const PR_LIST_DIFF_STATS_CONCURRENCY = 4;
/** Newest PRs per list that get diff stats; older rows go without. */
const PR_LIST_DIFF_STATS_MAX = 30;
interface PrCacheEntry {
    data: any[];
    fetchedAt: number;
    expiresAt: number;
}

const prListCache = new Map<string, PrCacheEntry>();

function makePrCacheKey(cacheScopeId: string, status: string, scope: string): string {
    return `${cacheScopeId}|${status}|${scope}`;
}

export class PullRequestRouteError extends Error {
    constructor(
        readonly statusCode: number,
        message: string,
        readonly body?: unknown,
    ) {
        super(message);
        this.name = 'PullRequestRouteError';
    }
}

async function resolvePullRequestsService(
    dataDir: string,
    svc: RepoTreeService,
    repoId: string,
): Promise<IPullRequestsService> {
    const repo = await svc.resolveRepo(repoId);
    if (!repo) {
        throw new PullRequestRouteError(404, `Repo ${repoId} not found`);
    }

    return createPullRequestsServiceForRepo(dataDir, repo);
}

async function createPullRequestsServiceForRepo(
    dataDir: string,
    repo: RepoInfo,
    cfg?: ProvidersFileConfig,
): Promise<IPullRequestsService> {
    cfg ??= await readProvidersConfig(dataDir);
    let options;
    try {
        options = await pullRequestsServiceOptions(dataDir, { remoteUrl: repo.remoteUrl ?? '', repoId: repo.id });
    } catch (error) {
        if (error instanceof AccountNotSignedInError) {
            throw new PullRequestRouteError(401, error.message, { error: 'account-not-signed-in', host: error.host, login: error.login, message: error.message });
        }
        throw error;
    }
    const prSvc = await ProviderFactory.createPullRequestsService(repo.remoteUrl ?? '', cfg, options);
    if (!prSvc || isNoAdoCredentials(prSvc)) {
        if (isNoAdoCredentials(prSvc)) {
            throw new PullRequestRouteError(401, 'no-ado-credentials', { error: 'no-ado-credentials' });
        }
        const detected = ProviderFactory.detectProviderType(repo.remoteUrl ?? '');
        throw new PullRequestRouteError(401, 'unconfigured', { error: 'unconfigured', detected, remoteUrl: repo.remoteUrl });
    }

    return prSvc;
}

/** Shared provider reads per list cache key, so concurrent list calls make one. */
const prListRefreshes = new Map<string, Promise<PrCacheEntry>>();

function refreshPullRequestListCache(
    dataDir: string,
    svc: RepoTreeService,
    repoId: string,
    workspaceId: string,
    cacheScopeId: string,
    status: string,
    scope: 'mine' | 'all',
    force = false,
): Promise<PrCacheEntry> {
    const key = makePrCacheKey(cacheScopeId, status, scope);
    const shared = prListRefreshes.get(key);
    if (shared && !force) return shared;
    const refresh = (async () => {
        const repo = await svc.resolveRepo(repoId);
        if (!repo) throw new PullRequestRouteError(404, `Repo ${repoId} not found`);
        const cfg = await readProvidersConfig(dataDir);
        const prSvc = await createPullRequestsServiceForRepo(dataDir, repo, cfg);
        const prs = await prSvc.listPullRequests(repoId, { status, top: PR_LIST_FETCH_TOP, scope });
        const fetchedAt = Date.now();
        const entry: PrCacheEntry = { data: [...prs], fetchedAt, expiresAt: fetchedAt + PR_LIST_TTL_MS };
        // Diff stats cost a full diff per PR (thousands of reads on Azure DevOps),
        // so the list answers after a short wait and the rest fill in behind it.
        const stats = fillPullRequestDiffStats(entry, cacheScopeId, repoId, prSvc, force,
            (prId, fetchDiff) => loadPullRequestPatch(repo, workspaceId, prId, cfg, fetchDiff));
        let waited: ReturnType<typeof setTimeout> | undefined;
        const budget = new Promise<void>(resolve => { waited = setTimeout(resolve, PR_LIST_DIFF_STATS_WAIT_MS); });
        try {
            await Promise.race([stats, budget]);
        } finally {
            clearTimeout(waited);
        }
        stats.catch(err => console.warn(`[pr-list] background diff stats stopped for repo=${repoId}: ${err instanceof Error ? err.message : String(err)}`));
        // Background fills update this same entry in place.
        prListCache.set(key, entry);
        return entry;
    })();
    prListRefreshes.set(key, refresh);
    const forget = () => { if (prListRefreshes.get(key) === refresh) prListRefreshes.delete(key); };
    refresh.then(forget, forget);
    return refresh;
}

export interface WarmPullRequestWorkspaceCacheOptions {
    dataDir: string;
    workspaceId: string;
    repoId: string;
    store?: ProcessStore;
    service?: RepoTreeService;
}

export async function warmPullRequestWorkspaceCache(options: WarmPullRequestWorkspaceCacheOptions): Promise<void> {
    const svc = options.service ?? new RepoTreeService(options.dataDir);
    const repo = await svc.resolveRepo(options.repoId);
    const prStorageScope = await resolvePrStorageScopeForRoute(svc, options.store, options.repoId, options.workspaceId, repo);
    await refreshPullRequestListCache(options.dataDir, svc, options.repoId, options.workspaceId, prStorageScope.storageOriginId, 'open', 'mine');
}

/**
 * Headless (request-less) fetch of a PR's checks + status for the trigger
 * CI-failure monitor. Reuses the exact server-side checks path the SPA route
 * uses — origin/workspace scope resolution via `resolveOriginPrRepoScopeForWorkspace`
 * and the provider PR service via `resolvePullRequestsService` — so it works for
 * remote clones (scope flows through the same storage-origin resolution) and
 * needs no HTTP request context. Throws `PullRequestRouteError` on scope/auth
 * failures; the caller decides how to react (the monitor keeps polling).
 */
export interface OriginPullRequestChecksSnapshot {
    prStatus: ProviderPullRequestStatus;
    prNumber: number | string;
    /** The PR's web page, when the provider reports it. */
    prUrl?: string;
    autoMerge?: ProviderPullRequestAutoMerge;
    /** PR head (source) branch name, when the provider reports it. */
    headRef?: string;
    /** PR head (source branch tip) commit SHA, when the provider reports it. */
    headSha?: string;
    baseSha?: string;
    baseRef?: string;
    prKey?: string;
    mergeability?: ProviderPullRequest['mergeability'];
    checksHeadSha?: string;
    checks: ProviderPullRequestCheck[];
}

export interface FetchOriginPullRequestChecksHeadlessOptions {
    dataDir: string;
    workspaceId: string;
    originId: string;
    prId: string;
    /** Optional repo id override (defaults to `workspaceId`). */
    repoId?: string;
    /**
     * A repo the caller resolved itself because it is not a registered
     * workspace (a sandbox repo). Its remote must resolve to `originId`.
     */
    repo?: RepoInfo;
    store?: ProcessStore;
    service?: RepoTreeService;
}

export async function fetchOriginPullRequestChecksHeadless(
    options: FetchOriginPullRequestChecksHeadlessOptions,
): Promise<OriginPullRequestChecksSnapshot> {
    let repoId: string;
    let prSvc: IPullRequestsService;
    if (options.repo) {
        const repoOrigin = resolveCanonicalOriginId({ remoteUrl: options.repo.remoteUrl, workspaceId: options.repo.id });
        if (repoOrigin !== options.originId) {
            throw new PullRequestRouteError(400, `Repo ${options.repo.name} resolves to origin ${repoOrigin}, not ${options.originId}`);
        }
        repoId = options.repo.id;
        prSvc = await createPullRequestsServiceForRepo(options.dataDir, options.repo);
    } else {
        const svc = options.service ?? new RepoTreeService(options.dataDir, undefined, options.store);
        const scope = await resolveOriginPrRepoScopeForWorkspace(
            options.workspaceId,
            options.repoId,
            options.originId,
            svc,
            options.store,
        );
        if (!scope.ok) {
            throw new PullRequestRouteError(scope.status, scope.message);
        }
        repoId = scope.value.repoId;
        prSvc = await resolvePullRequestsService(options.dataDir, svc, repoId);
    }
    const pr = await prSvc.getPullRequest(repoId, options.prId, { freshRefs: true });
    const checks = pr.status !== 'merged' && pr.status !== 'closed' && pr.headSha && typeof prSvc.getChecks === 'function'
        ? await prSvc.getChecks(repoId, options.prId, pr.headSha)
        : [];
    // Reject a head/base change during I/O rather than pairing old green checks
    // with a new provider merge preview.
    const current = pr.status === 'merged' || pr.status === 'closed'
        ? pr : await prSvc.getPullRequest(repoId, options.prId, { freshRefs: true });
    const stable = current.headSha === pr.headSha && current.baseSha === pr.baseSha;
    const identity = parsePullRequestUrl(current.url);
    const headRef = typeof current.sourceBranch === 'string' && current.sourceBranch.trim() ? current.sourceBranch.trim() : undefined;
    const headSha = typeof current.headSha === 'string' && current.headSha.trim() ? current.headSha.trim() : undefined;
    return {
        prStatus: current.status,
        prNumber: current.number,
        ...(typeof current.url === 'string' && current.url ? { prUrl: current.url } : {}),
        ...(current.autoMerge !== undefined ? { autoMerge: current.autoMerge } : {}),
        ...(headRef !== undefined ? { headRef } : {}),
        ...(headSha !== undefined ? { headSha } : {}),
        baseSha: current.baseSha,
        baseRef: current.targetBranch,
        ...(identity ? { prKey: JSON.stringify([identity.provider, identity.host,
            identity.repoPath.toLowerCase(), identity.number]) } : {}),
        mergeability: stable ? current.mergeability : { state: 'unknown' },
        ...(stable && headSha ? { checksHeadSha: headSha } : {}),
        checks: stable ? checks : [],
    };
}

/** Overrides how long list reads wait for diff stats (undefined restores the default). Tests only. */
export function setPrListDiffStatsWaitForTests(ms?: number): void {
    PR_LIST_DIFF_STATS_WAIT_MS = ms ?? 1_500;
}

/** Clear all cached PR list entries. Exported for testing. */
export function clearPrListCache(): void {
    prListCache.clear();
    prListRefreshes.clear();
    prDiffStatsCache.clear();
    prRawDiffCache.clear();
}

function getPullRequestProviderId(pr: any): number | string | undefined {
    return pr?.number ?? pr?.id;
}

interface DiffStats { additions: number; deletions: number; changedFiles: number }

/** Last diff stats per PR, reused while its base and head commits are unchanged. */
const prDiffStatsCache = new Map<string, { baseSha: string; headSha: string; stats: DiffStats }>();
const PR_DIFF_STATS_CACHE_MAX = 2_000;

function rememberDiffStats(key: string, baseSha: string, headSha: string, stats: DiffStats): void {
    prDiffStatsCache.delete(key);
    prDiffStatsCache.set(key, { baseSha, headSha, stats });
    if (prDiffStatsCache.size > PR_DIFF_STATS_CACHE_MAX) {
        const oldest = prDiffStatsCache.keys().next().value;
        if (oldest !== undefined) prDiffStatsCache.delete(oldest);
    }
}

/**
 * Adds `diffStats` to the newest PRs of a list entry in place, a few PRs at a
 * time. Unchanged PRs reuse their last stats unless `force`. Rejects only
 * when the native addon is missing.
 */
async function fillPullRequestDiffStats(
    entry: PrCacheEntry,
    cacheScopeId: string,
    repoId: string,
    prSvc: IPullRequestsService,
    force: boolean,
    loadPatch: (prId: number | string, fetchDiff: () => Promise<string>) => ReturnType<typeof loadPullRequestPatch>,
): Promise<void> {
    const getDiff = prSvc.getDiff?.bind(prSvc);
    if (!getDiff) return;
    const targets = sortPullRequestsByCreatedDesc(entry.data).slice(0, PR_LIST_DIFF_STATS_MAX);
    const fill = async (pr: any) => {
        const prId = getPullRequestProviderId(pr);
        if (prId == null) return;
        const key = `${cacheScopeId}|${repoId}|${prId}`;
        const known = prDiffStatsCache.get(key);
        let diffStats: DiffStats | undefined;
        if (!force && known && pr.headSha && pr.baseSha && known.headSha === pr.headSha && known.baseSha === pr.baseSha) {
            diffStats = known.stats;
        } else {
            try {
                const { summary } = await loadPatch(prId, () => readPullRequestRawDiff(cacheScopeId, String(prId), pr, () => getDiff(repoId, prId), force));
                diffStats = { additions: summary.additions, deletions: summary.deletions, changedFiles: summary.filesChanged };
                if (pr.headSha && pr.baseSha) rememberDiffStats(key, pr.baseSha, pr.headSha, diffStats);
            } catch (err) {
                rethrowIfAddonUnavailable(err);
                console.warn(
                    `[pr-list] failed to load diff stats for repo=${repoId} pr=${prId}: ${err instanceof Error ? err.message : String(err)}`,
                );
                return;
            }
        }
        const at = entry.data.indexOf(pr);
        if (at >= 0) entry.data[at] = { ...pr, diffStats };
    };
    let next = 0;
    const worker = async () => {
        while (next < targets.length) await fill(targets[next++]);
    };
    await Promise.all(Array.from({ length: Math.min(PR_LIST_DIFF_STATS_CONCURRENCY, targets.length) }, worker));
}

// ============================================================================
// PR detail cache (in-memory; 45 s for open/draft, 10 min for merged/closed)
// ============================================================================

const PR_DETAIL_TTL_MS = 10 * 60 * 1000;
/**
 * Lifetime of what is still moving on an open or draft pull request. It stays
 * under the dashboard row's 60 s timer: an entry stored just after the timer
 * fired must be expired by the next one.
 */
const PR_OPEN_TTL_MS = 45 * 1000;
/** Finished checks with a failure: a rerun starts without a new commit. */
const PR_FAILED_CHECKS_TTL_MS = 3 * 60 * 1000;

/** Detail of an open or draft PR is re-read every poll; a settled one keeps its long lifetime. */
function prDetailLifetime(pr: { status?: string } | undefined): { ttlMs: number; serveStale?: boolean } {
    return prSettled(pr) ? { ttlMs: PR_DETAIL_TTL_MS } : { ttlMs: PR_OPEN_TTL_MS, serveStale: false };
}

/**
 * How long checks of an open or draft PR stay current: a minute-ish while any
 * is unfinished (or none are listed), 3 minutes with a failure, else as long as
 * the head commit stays the same.
 */
function openChecksLifetime(checks: ReadonlyArray<{ status?: string }>): { ttlMs: number; serveStale?: boolean } {
    if (checks.length === 0 || checks.some(c => c.status === 'pending' || c.status === 'running' || c.status === 'unknown')) {
        return { ttlMs: PR_OPEN_TTL_MS, serveStale: false };
    }
    return { ttlMs: checks.some(c => c.status === 'failure') ? PR_FAILED_CHECKS_TTL_MS : PR_CHECKS_TTL_MS };
}

/** Merged and closed pull requests rarely change; any other state is still moving. */
function prSettled(pr: { status?: string } | undefined): boolean {
    return pr?.status === 'merged' || pr?.status === 'closed';
}

interface PrDetailCacheEntry {
    data: any;
    expiresAt: number;
    ttlMs?: number;
    serveStale?: false;
}

const prDetailCache = new Map<string, PrDetailCacheEntry>();

function makePrDetailCacheKey(cacheScopeId: string, prId: string): string {
    return `${cacheScopeId}|${prId}`;
}

async function getCachedPullRequestDetail(
    cacheScopeId: string,
    repoId: string,
    prId: string,
    getPullRequest: (repoId: string, prId: string) => Promise<ProviderPullRequest>,
    force = false,
): Promise<ProviderPullRequest> {
    return readThroughPrCache({
        cache: prDetailCache,
        key: makePrDetailCacheKey(cacheScopeId, prId),
        label: 'pr-detail-cache',
        ttlMs: PR_DETAIL_TTL_MS,
        lifetime: prDetailLifetime,
        force,
        load: () => getPullRequest(repoId, prId),
    });
}

/** Clear all cached PR detail entries (and all sub-endpoint caches). Exported for testing. */
export function clearPrDetailCache(): void {
    prDetailCache.clear();
    clearPrReadInflightForTests();
    prThreadsCache.clear();
    prCommitsCache.clear();
    prReviewersCache.clear();
    prChecksCache.clear();
}

// ============================================================================
// PR sub-endpoint caches (threads/commits/reviewers/checks)
// ============================================================================

const PR_THREADS_TTL_MS  = 10 * 60 * 1000;
const PR_COMMITS_TTL_MS  = 30 * 60 * 1000;
const PR_REVIEWERS_TTL_MS = 30 * 60 * 1000;
const PR_CHECKS_TTL_MS   = 10 * 60 * 1000;

interface PrSubCacheEntry {
    data: any;
    expiresAt: number;
}

const prThreadsCache   = new Map<string, PrSubCacheEntry>();
const prCommitsCache   = new Map<string, PrSubCacheEntry>();
const prReviewersCache = new Map<string, PrSubCacheEntry>();
const prChecksCache    = new Map<string, PrSubCacheEntry>();

/** Cache key for per-PR sub-endpoint caches — same format as detail cache. */
function makePrSubCacheKey(cacheScopeId: string, prId: string): string {
    return `${cacheScopeId}|${prId}`;
}

/** Clear all cached PR threads entries. Exported for testing. */
export function clearPrThreadsCache(): void {
    prThreadsCache.clear();
}

/** Clear all cached PR commits entries. Exported for testing. */
export function clearPrCommitsCache(): void {
    prCommitsCache.clear();
}

/** Clear all cached PR reviewers entries. Exported for testing. */
export function clearPrReviewersCache(): void {
    prReviewersCache.clear();
}

/** Clear all cached PR checks entries. Exported for testing. */
export function clearPrChecksCache(): void {
    prChecksCache.clear();
}

/** Evict all per-PR sub-endpoint cache entries for one PR (used by force-refresh). */
function clearPrSubCacheEntries(cacheScopeId: string, prId: string): void {
    const key = makePrSubCacheKey(cacheScopeId, prId);
    prThreadsCache.delete(key);
    prCommitsCache.delete(key);
    prReviewersCache.delete(key);
    prChecksCache.delete(key);
}

// ============================================================================
// PR raw diff cache
// ============================================================================

/**
 * Raw provider diffs keyed by PR and the base and head commits they were read
 * at, so an entry never goes stale. An Azure DevOps diff is two file reads per
 * changed file, so reading it again for every file a reviewer opened made large
 * PRs crawl. The list's diff-stats fill, the diff view and each file click share
 * one read (and concurrent misses one provider call).
 */
const prRawDiffCache = createCache<string>({ namespace: 'pr-raw-diff', immutable: true, maxSize: 30 });

/**
 * The PR's raw diff, read once per base/head pair. Without both commits it is
 * read every time. `force` reads again and replaces the entry.
 */
export async function readPullRequestRawDiff(
    cacheScopeId: string,
    prId: string,
    commits: { baseSha?: string; headSha?: string } | undefined,
    fetchDiff: () => Promise<string>,
    force = false,
): Promise<string> {
    const baseSha = commits?.baseSha?.trim();
    const headSha = commits?.headSha?.trim();
    if (!baseSha || !headSha) {
        return fetchDiff();
    }
    const key = `${cacheScopeId}|${prId}|${baseSha}..${headSha}`;
    if (force) prRawDiffCache.delete(key);
    return prRawDiffCache.getOrCompute(key, fetchDiff);
}

type FullContextUnavailableReason =
    | 'pr-detail-unavailable'
    | 'missing-pr-shas'
    | 'missing-local-path'
    | 'git-diff-failed'
    | 'git-fetch-failed';

interface FullContextDiffResult {
    diff: string | null;
    unavailableReason?: FullContextUnavailableReason;
}

/**
 * A missing or capability-stale addon is never one of the outcomes below.
 *
 * Every git caller in this file answers a failure with silence — `false` from
 * `hasGitCommit`/`isGitRepo`, a `console.warn` from the fetch loop, an
 * `unavailableReason` code from the diff. None of those words reach the user,
 * so a broken binary would show up as "this PR's commits aren't here" forever
 * rather than as the rebuild instruction it is.
 */
function rethrowIfAddonUnavailable(err: unknown): void {
    if (err instanceof NativeAddonLoadError) {
        throw err;
    }
}

function isMissingCommitError(err: unknown): boolean {
    const message = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
    return message.includes('bad object')
        || message.includes('unknown revision')
        || message.includes('ambiguous argument')
        || message.includes('invalid object')
        || message.includes('needed a single revision')
        || message.includes('not a valid object name');
}

/**
 * Run a git command against the repo clone at `localPath`.
 *
 * Runs in the native addon on a libuv worker rather than as a child process
 * spawned from Node. `git fetch` is a network operation and still shells out to
 * the git CLI — from Rust — so the user's credential helper and SSH agent reach
 * a private remote exactly as before.
 *
 * Rejects with `git <args> failed: <stderr>`, which is what
 * {@link isMissingCommitError} reads: git puts `fatal: bad object <sha>` on
 * stderr, so the substrings it matches survive the move.
 */
async function runGit(localPath: string, args: string[], timeout = 10_000): Promise<string> {
    return execGitAsync(args, localPath, { timeout });
}

async function hasGitCommit(localPath: string, sha: string): Promise<boolean> {
    try {
        await runGit(localPath, ['cat-file', '-e', `${sha}^{commit}`]);
        return true;
    } catch (err) {
        rethrowIfAddonUnavailable(err);
        return false;
    }
}

/**
 * Whether `localPath` sits inside a repository.
 *
 * `gitResolvedGitDir` is the exact twin of the `rev-parse --git-dir` this
 * asked before, down to answering for a bare repository, where
 * `--show-toplevel` would not. It resolves with `null` rather than exiting
 * non-zero for a path that is not a repository or does not exist.
 *
 * A clone inside a WSL distro keeps the command, because every other git call
 * on this path goes through {@link runGit} and reaches git through `wsl.exe`.
 */
async function isGitRepo(localPath: string): Promise<boolean> {
    try {
        if (resolveWorkspaceExecutionContext(localPath).kind === 'wsl') {
            await runGit(localPath, ['rev-parse', '--git-dir']);
            return true;
        }
        return (await loadNativeGit().gitResolvedGitDir(localPath)) !== null;
    } catch (err) {
        rethrowIfAddonUnavailable(err);
        return false;
    }
}

function pushUnique(values: string[], value: string | undefined): void {
    const trimmed = value?.trim();
    if (trimmed && !values.includes(trimmed)) {
        values.push(trimmed);
    }
}

/** `refs/heads/<name>` for a bare branch name; full refs pass through. */
function branchRef(branch: string | undefined): string | undefined {
    const name = branch?.trim();
    if (!name) return undefined;
    return name.startsWith('refs/') ? name : `refs/heads/${name}`;
}

function buildFetchCandidates(remote: string, prId: string, prData: ProviderPullRequest, missingBase: boolean, missingHead: boolean): string[] {
    const candidates: string[] = [];
    if (missingBase) {
        pushUnique(candidates, prData.baseSha);
        pushUnique(candidates, branchRef(prData.targetBranch));
    }

    if (missingHead) {
        pushUnique(candidates, prData.headSha);
        pushUnique(candidates, branchRef(prData.sourceBranch));
        // GitHub's PR ref; Azure DevOps has no `refs/pull/<n>/head`.
        if (!ProviderFactory.parseAdoRemote(remote)) {
            pushUnique(candidates, `refs/pull/${prId}/head`);
        }
    }

    return candidates;
}

/** Total time one PR's commit fetch may spend across its candidates. */
const PR_FETCH_BUDGET_MS = 45_000;
const PR_FETCH_TIMEOUT_MS = 30_000;

// In-flight PR commit fetches, keyed by `localPath:headSha`. Concurrent callers
// for the same PR head (e.g. several files opened at once, or a view-open
// warm-up racing the first file click) share one `git fetch` instead of each
// spawning their own. The entry is removed once the fetch settles.
const inFlightPrFetches = new Map<string, Promise<boolean>>();

/**
 * Deduplicate concurrent runs that share a key: the first caller starts `run()`,
 * later callers with the same key reuse the same in-flight promise until it
 * settles. Exported for testing.
 */
export function dedupePrFetch(key: string, run: () => Promise<boolean>): Promise<boolean> {
    const existing = inFlightPrFetches.get(key);
    if (existing) return existing;
    const promise = run();
    inFlightPrFetches.set(key, promise);
    // `.finally()` returns a *new* promise that settles the same way, and
    // nothing awaits this one -- so a rejecting fetch lands as an unhandled
    // rejection even though every caller handles the promise this returns.
    // The rejection belongs to them; the cleanup branch only needs the tick.
    void promise
        .finally(() => {
            if (inFlightPrFetches.get(key) === promise) {
                inFlightPrFetches.delete(key);
            }
        })
        .catch(() => {});
    return promise;
}

/**
 * Deduped wrapper around {@link fetchMissingPrCommits}: concurrent callers for
 * the same `localPath + headSha` share a single `git fetch`.
 */
function fetchMissingPrCommitsDeduped(
    localPath: string,
    remote: string,
    prId: string,
    prData: ProviderPullRequest,
): Promise<boolean> {
    const headSha = prData.headSha?.trim();
    if (!headSha) {
        return fetchMissingPrCommits(localPath, remote, prId, prData);
    }
    return dedupePrFetch(`${localPath}:${headSha}`, () =>
        fetchMissingPrCommits(localPath, remote, prId, prData),
    );
}

async function fetchMissingPrCommits(
    localPath: string,
    remote: string,
    prId: string,
    prData: ProviderPullRequest,
): Promise<boolean> {
    const baseSha = prData.baseSha;
    const headSha = prData.headSha;
    if (!baseSha || !headSha) return false;

    let missingBase = !(await hasGitCommit(localPath, baseSha));
    let missingHead = !(await hasGitCommit(localPath, headSha));
    if (!missingBase && !missingHead) return true;

    // Only a real clone can be fetched into. Guards the fire-and-forget warm-up
    // (which calls this directly) from attempting a network `git fetch` against
    // a path that isn't a git repo.
    if (!(await isGitRepo(localPath))) return false;

    const candidates = buildFetchCandidates(remote, prId, prData, missingBase, missingHead);
    // A remote that stalls stalls every candidate, so the candidates share one budget.
    const deadline = Date.now() + PR_FETCH_BUDGET_MS;
    for (const candidate of candidates) {
        const left = deadline - Date.now();
        if (left <= 0) {
            console.warn(`[pr-full-context] giving up fetching pr=${prId} after ${PR_FETCH_BUDGET_MS} ms`);
            break;
        }
        try {
            await execGitAsync(['fetch', '--no-tags', '--quiet', remote, candidate], localPath, { timeout: Math.min(PR_FETCH_TIMEOUT_MS, left), env: await gitNetworkEnv(localPath) });
        } catch (err) {
            rethrowIfAddonUnavailable(err);
            console.warn(`[pr-full-context] failed to fetch ${candidate}: ${err instanceof Error ? err.message : String(err)}`);
        }

        missingBase = !(await hasGitCommit(localPath, baseSha));
        missingHead = !(await hasGitCommit(localPath, headSha));
        if (!missingBase && !missingHead) return true;
    }

    return false;
}

/**
 * Attempt to produce a full-file-context diff by running `git diff -U99999`
 * with the PR's base and head SHAs against the local repo checkout. When the
 * SHAs are missing locally, fetch PR refs/commits into the requested repo
 * without checking out branches or modifying the working tree.
 *
 * Exported only so a test can reach the whole git chain behind it —
 * `hasGitCommit`, `isGitRepo` and the fetch loop are all private and all funnel
 * through here.
 */
export async function getFullContextFileDiff(
    localPath: string,
    remote: string,
    prId: string,
    prData: ProviderPullRequest,
    filePath: string,
    signal?: AbortSignal,
): Promise<FullContextDiffResult> {
    signal?.throwIfAborted();
    const baseSha = prData.baseSha;
    const headSha = prData.headSha;
    if (!baseSha || !headSha) {
        return { diff: null, unavailableReason: 'missing-pr-shas' };
    }

    try {
        const { content: { raw: stdout } } = await loadComparisonPatch(localPath, baseSha, headSha, filePath, { contextLines: 99999, signal });
        signal?.throwIfAborted();
        return { diff: stdout || null, unavailableReason: stdout ? undefined : 'git-diff-failed' };
    } catch (err) {
        signal?.throwIfAborted();
        rethrowIfAddonUnavailable(err);
        if (!isMissingCommitError(err)) {
            console.warn(`[pr-full-context] git diff failed before fetch: ${err instanceof Error ? err.message : String(err)}`);
            return { diff: null, unavailableReason: 'git-diff-failed' };
        }
    }

    const fetched = await fetchMissingPrCommitsDeduped(localPath, remote, prId, prData);
    signal?.throwIfAborted();
    if (!fetched) {
        return { diff: null, unavailableReason: 'git-fetch-failed' };
    }

    try {
        const { content: { raw: stdout } } = await loadComparisonPatch(localPath, baseSha, headSha, filePath, { contextLines: 99999, signal });
        signal?.throwIfAborted();
        return { diff: stdout || null, unavailableReason: stdout ? undefined : 'git-diff-failed' };
    } catch (err) {
        signal?.throwIfAborted();
        rethrowIfAddonUnavailable(err);
        console.warn(`[pr-full-context] git diff failed after fetch: ${err instanceof Error ? err.message : String(err)}`);
        return { diff: null, unavailableReason: 'git-diff-failed' };
    }
}

/**
 * Fire-and-forget warm-up of a PR's base/head commits into the local clone.
 * Runs when the PR diff view opens so the commits are usually already present
 * by the time the user clicks a file, hiding the one unavoidable `git fetch`.
 * Best-effort: never blocks the response and never throws.
 */
function warmFullContextCommits(repo: RepoInfo | undefined, prId: string, prData: ProviderPullRequest | undefined): void {
    if (!repo?.localPath || !prData) return;
    fetchMissingPrCommitsDeduped(repo.localPath, repo.remoteUrl ?? 'origin', prId, prData).catch(err => {
        console.warn(`[pr-full-context] warm-up fetch failed for pr=${prId}: ${err instanceof Error ? err.message : String(err)}`);
    });
}

async function resolvePullRequestDetailForFullContext(
    cacheScopeId: string,
    repoId: string,
    prId: string,
    getPullRequest: (repoId: string, prId: string) => Promise<ProviderPullRequest>,
    signal: AbortSignal,
): Promise<ProviderPullRequest | undefined> {
    try {
        signal.throwIfAborted();
        const pr = await getPullRequest(repoId, prId);
        signal.throwIfAborted();
        const life = prDetailLifetime(pr);
        prDetailCache.set(makePrDetailCacheKey(cacheScopeId, prId), {
            data: pr,
            expiresAt: Date.now() + life.ttlMs,
            ...(life.ttlMs !== PR_DETAIL_TTL_MS ? { ttlMs: life.ttlMs } : {}),
            ...(life.serveStale === false ? { serveStale: false as const } : {}),
        });
        return pr;
    } catch (err) {
        signal.throwIfAborted();
        console.warn(`[pr-full-context] failed to resolve PR detail for repo=${repoId} pr=${prId}: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
    }
}

// ============================================================================
// Registration
// ============================================================================

/**
 * Pull request reads and writes as PullRequestService serves them. `repoId` is
 * the workspace (repo) id; errors are {@link PullRequestRouteError}s with an
 * HTTP-like status (401 bodies carry `{ error: 'unconfigured' | ... }`).
 */
export interface PullRequestActions {
    threads(repoId: string, prId: string): Promise<{ threads: unknown[] }>;
    reviewers(repoId: string, prId: string, force?: boolean): Promise<{ reviewers: unknown[] }>;
    commits(repoId: string, prId: string): Promise<{ commits: unknown[] }>;
    checks(repoId: string, prId: string, force?: boolean): Promise<{ checks: unknown[] }>;
    setAutoMerge(repoId: string, prId: string, enabled: boolean, mergeMethod?: string): Promise<void>;
    /** One page of the repo's pull requests, newest created first, from a 60-minute cache. */
    list(repoId: string, options?: PullRequestListOptions): Promise<{ pullRequests: any[]; total: number; fetchedAt: number }>;
    /** One pull request with its detail fields, from a cache (45 seconds while open or draft, 10 minutes once merged or closed). */
    get(repoId: string, prId: string, force?: boolean): Promise<ProviderPullRequest>;
    /** The whole pull request's unified diff. */
    diff(repoId: string, prId: string, signal?: AbortSignal): Promise<string>;
    /** One file's diff; `fullContext` reads the whole file from the local clone. */
    fileDiff(repoId: string, prId: string, filePath: string, fullContext?: boolean, signal?: AbortSignal): Promise<PullRequestFileDiff>;
    /** Both full texts of one file. */
    fileContent(repoId: string, prId: string, filePath: string): Promise<Awaited<ReturnType<typeof loadPullRequestFileContent>>>;
    /** Chat bindings of the repo's origin, keyed by pull request id. */
    listChats(repoId: string, filter?: { chatId?: string; prId?: string }): Promise<Record<string, { taskId: string; createdAt: string }>>;
    /** Bind a chat to the pull request, or unbind it with an empty `chatId`. */
    setChat(repoId: string, prId: string, chatId: string): Promise<void>;
    /** Unbind the pull request's chat and archive it; answers the archived chat id. */
    startFreshChat(repoId: string, prId: string): Promise<string | null>;
    getReviewProgress(repoId: string, prId: string, headSha: string): Promise<unknown>;
    saveReviewProgress(repoId: string, prId: string, input: unknown): Promise<unknown>;
    listRecent(repoId: string): Promise<unknown[]>;
    recordRecent(repoId: string, input: unknown): Promise<unknown[]>;
    removeRecent(repoId: string, prNumber: number): Promise<unknown[]>;
    /** Post one review (verdict, body, line comments). */
    submitReview(repoId: string, prId: string, input: SubmitReviewInput): Promise<SubmittedReview>;
    /** Start a comment thread; answers it in the provider's thread shape. */
    createReviewThread(repoId: string, prId: string, input: CreateReviewThreadInput): Promise<unknown>;
    /** Reply to a thread; answers the comment in the provider's shape. */
    replyToThread(repoId: string, prId: string, threadId: string, body: string): Promise<unknown>;
    setThreadResolved(repoId: string, prId: string, threadId: string, resolved: boolean): Promise<void>;
    /**
     * Set a thread's state. Providers with only resolve/reopen (GitHub) take
     * `active` and `resolved`; other states answer 409.
     */
    setThreadStatus(repoId: string, prId: string, threadId: string, status: CommentThreadStatus): Promise<void>;
    /** Mark a reviewer required or optional; answers the reviewer in the provider's shape. */
    setReviewerRequired(repoId: string, prId: string, reviewerId: string, required: boolean): Promise<unknown>;
    /** The end of one check's log, for a check id `checks` answers. */
    checkLog(repoId: string, prId: string, checkId: string, tailLines: number): Promise<CheckLog>;
    /** Whether the account the server uses for the repo wrote the pull request; undefined when unknown. */
    viewerIsAuthor(repoId: string, prId: string): Promise<boolean | undefined>;
    /** The account the server uses for the repo (cached), or undefined when the provider can't say. */
    viewer(repoId: string, prId: string): Promise<{ id?: string; login?: string } | undefined>;
    /** Merge now; 409 when the pull request can't be merged. */
    merge(repoId: string, prId: string, input: MergePullRequestInput): Promise<MergePullRequestResult>;
}

export interface PullRequestListOptions {
    /** open (default), closed, merged or all, as the provider reads them. */
    status?: string;
    /** mine (default) or all. */
    scope?: 'mine' | 'all';
    top?: number;
    skip?: number;
    force?: boolean;
    /** Matches author display names or ids. */
    author?: string;
    /** Matches titles. */
    search?: string;
}

export interface PullRequestFileDiff {
    diff: string;
    fullContextUnavailable?: boolean;
    fullContextUnavailableReason?: string;
}

/**
 * Builds the pull request actions for PullRequestService.
 *
 * @param dataDir - CoC data directory (e.g. ~/.coc)
 * @param service - Shared RepoTreeService instance (singleton)
 * @param store - Process store, for chat bindings, review progress and recently opened pull requests
 */
/** Who each repo's provider account is, by storage scope: one users read per 10 minutes. */
const VIEWER_TTL_MS = 10 * 60_000;
const viewerCache = new Map<string, { viewer: { id?: string; login?: string }; expiresAt: number }>();

export function createPullRequestActions(
    dataDir: string,
    service?: RepoTreeService,
    store?: ProcessStore,
): PullRequestActions {
    const svc = service ?? new RepoTreeService(dataDir, undefined, store);
    const reviewProgress = store ? new ReviewProgressStore(store.getDatabase(), dataDir) : undefined;
    const recentOpened = store ? new RecentOpenedPullRequestStore(store.getDatabase(), dataDir) : undefined;
    const chatBindings = store ? createPrChatBindings(store) : undefined;
    async function listPullRequests(
        options: {
            workspaceId: string;
            repoId: string;
            storageScope: PullRequestStorageScope;
        },
        query: PullRequestListOptions,
    ): Promise<{ pullRequests: any[]; total: number; fetchedAt: number }> {
        const status = query.status || 'open';
        const providerScope: 'mine' | 'all' = query.scope === 'all' ? 'all' : 'mine';
        const top = Math.min(query.top ?? 25, 100);
        const skip = query.skip ?? 0;
        const force = query.force === true;
        const cacheScopeId = options.storageScope.storageOriginId;
        const cacheKey = makePrCacheKey(cacheScopeId, status, providerScope);

        let entry: PrCacheEntry;

        const cached = !force ? prListCache.get(cacheKey) : undefined;
        if (force) prListCache.delete(cacheKey);

        if (cached && cached.expiresAt > Date.now()) {
            entry = cached;
        } else {
            entry = await refreshPullRequestListCache(dataDir, svc, options.repoId, options.workspaceId, cacheScopeId, status, providerScope, force);
        }

        // Fixed order: newest-created first, applied before paging so infinite-scroll
        // page boundaries stay stable.
        const pool = sortPullRequestsByCreatedDesc(entry.data);
        let page = pool.slice(skip, skip + top);

        if (query.author) {
            const authorFilter = query.author.toLowerCase();
            page = page.filter((pr: any) =>
                pr.author?.displayName?.toLowerCase().includes(authorFilter) ||
                pr.author?.id?.toLowerCase().includes(authorFilter),
            );
        }
        if (query.search) {
            const searchFilter = query.search.toLowerCase();
            page = page.filter((pr: any) => pr.title.toLowerCase().includes(searchFilter));
        }

        return { pullRequests: page, total: page.length, fetchedAt: entry.fetchedAt };
    }

    async function getPullRequestDetail(
        options: {
            repoId: string;
            prId: string;
            cacheScopeId: string;
            repo?: RepoInfo;
            force?: boolean;
        },
    ): Promise<ProviderPullRequest> {
        const force = options.force === true;
        const cacheKey = makePrDetailCacheKey(options.cacheScopeId, options.prId);

        if (force) {
            prDetailCache.delete(cacheKey);
            clearPrSubCacheEntries(options.cacheScopeId, options.prId);
            console.debug(`[pr-detail-cache] bypass key=${cacheKey}`);
        }

        // Fresh or recently expired entries answer at once (the latter refresh
        // in the background); misses share one provider read.
        const pr = await getCachedPullRequestDetail(
            options.cacheScopeId,
            options.repoId,
            options.prId,
            async (repoId, prId) => {
                const prSvc = await resolvePullRequestsService(dataDir, svc, repoId);
                return prSvc.getPullRequest(repoId, prId);
            },
            force,
        );
        // View-open warm-up: prefetch the PR's commits into the local clone
        // so the first full-context file open skips its `git fetch`.
        warmFullContextCommits(options.repo, options.prId, pr);
        return pr;
    }

    const serviceForRepo = (repo: RepoInfo, cfg?: ProvidersFileConfig) =>
        createPullRequestsServiceForRepo(dataDir, repo, cfg);

    type PrReadOptions = { repoId: string; prId: string; repo: RepoInfo; cacheScopeId: string; force?: boolean };

    async function loadPullRequestThreads(options: PrReadOptions): Promise<{ threads: unknown[] }> {
        const cacheKey = makePrSubCacheKey(options.cacheScopeId, options.prId);
        const cached = prThreadsCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
            console.debug(`[pr-threads-cache] hit key=${cacheKey}`);
            return cached.data as { threads: unknown[] };
        }

        const prSvc = await serviceForRepo(options.repo);
        const threads = await prSvc.getThreads(options.repoId, options.prId);
        const result = { threads };
        prThreadsCache.set(cacheKey, { data: result, expiresAt: Date.now() + PR_THREADS_TTL_MS });
        console.debug(`[pr-threads-cache] set key=${cacheKey}`);
        return result;
    }

    async function loadPullRequestReviewers(options: PrReadOptions): Promise<{ reviewers: unknown[] }> {
        const cacheKey = makePrSubCacheKey(options.cacheScopeId, options.prId);
        if (options.force) {
            prReviewersCache.delete(cacheKey);
            console.debug(`[pr-reviewers-cache] bypass key=${cacheKey}`);
        }
        return await readThroughPrCache({
            cache: prReviewersCache,
            key: cacheKey,
            label: 'pr-reviewers-cache',
            ttlMs: PR_REVIEWERS_TTL_MS,
            force: options.force,
            load: async () => {
                const prSvc = await serviceForRepo(options.repo);
                return { reviewers: await prSvc.getReviewers(options.repoId, options.prId) };
            },
        }) as { reviewers: unknown[] };
    }

    async function loadPullRequestCommits(options: PrReadOptions): Promise<{ commits: unknown[] }> {
        const cacheKey = makePrSubCacheKey(options.cacheScopeId, options.prId);
        const cached = prCommitsCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
            console.debug(`[pr-commits-cache] hit key=${cacheKey}`);
            return cached.data as { commits: unknown[] };
        }

        const prSvc = await serviceForRepo(options.repo);
        if (typeof prSvc.getCommits !== 'function') {
            return { commits: [] };
        }

        const commits = await prSvc.getCommits(options.repoId, options.prId);
        const result = { commits };
        prCommitsCache.set(cacheKey, { data: result, expiresAt: Date.now() + PR_COMMITS_TTL_MS });
        console.debug(`[pr-commits-cache] set key=${cacheKey}`);
        return result;
    }

    async function loadPullRequestChecks(options: PrReadOptions): Promise<{ checks: unknown[] }> {
        const cacheKey = makePrSubCacheKey(options.cacheScopeId, options.prId);
        if (options.force) {
            // Smart-poll / manual refresh asks for fresh check statuses, bypassing
            // the 10-min cache (AC-05 force-refresh).
            prChecksCache.delete(cacheKey);
            console.debug(`[pr-checks-cache] bypass key=${cacheKey}`);
        }
        // The pull request decides the lifetime and which head commit the
        // checks belong to; it is read through its own cache, so this adds no
        // provider call when the row has just read it.
        const detail = await getCachedPullRequestDetail(
            options.cacheScopeId,
            options.repoId,
            options.prId,
            async (repoId, prId) => (await serviceForRepo(options.repo)).getPullRequest(repoId, prId),
        ).catch(() => undefined);
        const settled = prSettled(detail);
        return await readThroughPrCache({
            cache: prChecksCache,
            key: cacheKey,
            label: 'pr-checks-cache',
            ttlMs: PR_CHECKS_TTL_MS,
            lifetime: result => (settled ? { ttlMs: PR_CHECKS_TTL_MS } : openChecksLifetime((result as { checks: Array<{ status?: string }> }).checks)),
            ...(!settled && detail?.headSha ? { tag: detail.headSha } : {}),
            force: options.force,
            load: async () => {
                const prSvc = await serviceForRepo(options.repo);
                return { checks: typeof prSvc.getChecks === 'function' ? await prSvc.getChecks(options.repoId, options.prId) : [] };
            },
        }) as { checks: unknown[] };
    }

    /** The PR's raw diff through the shared cache, keyed by the commits its cached detail names. */
    async function readCachedRawDiff(
        options: { repoId: string; prId: string; cacheScopeId: string },
        prSvc: IPullRequestsService,
        getDiff: (repoId: string, prId: string) => Promise<string>,
    ): Promise<string> {
        const detail = await getCachedPullRequestDetail(
            options.cacheScopeId, options.repoId, options.prId, prSvc.getPullRequest.bind(prSvc),
        ).catch(() => undefined);
        return readPullRequestRawDiff(options.cacheScopeId, options.prId, detail, () => getDiff(options.repoId, options.prId));
    }

    async function loadPullRequestFileDiff(
        options: { workspaceId: string; repoId: string; prId: string; filePath: string; repo: RepoInfo; cacheScopeId: string; fullContext: boolean },
        signal: AbortSignal,
    ): Promise<PullRequestFileDiff> {
        const fullContext = options.fullContext;

        const cfg = await readProvidersConfig(dataDir);
        signal.throwIfAborted();
        const prSvc = await serviceForRepo(options.repo, cfg);
        signal.throwIfAborted();
        const getDiff = prSvc.getDiff?.bind(prSvc);
        if (!getDiff) {
            return { diff: '' };
        }
        const loadFilePatch = async () => {
            const patch = await loadPullRequestPatch(options.repo, options.workspaceId, options.prId, cfg,
                () => readCachedRawDiff(options, prSvc, getDiff), signal);
            return patch.files.find(file => file.path === options.filePath)?.raw ?? '';
        };

        // Full context uses local Git first; supplied hunks are fetched only for fallback.
        if (fullContext) {
            const prData = await resolvePullRequestDetailForFullContext(
                options.cacheScopeId,
                options.repoId,
                options.prId,
                prSvc.getPullRequest.bind(prSvc),
                signal,
            );
            let unavailableReason: FullContextUnavailableReason;
            if (!prData) {
                unavailableReason = 'pr-detail-unavailable';
            } else if (options.repo.localPath) {
                const fullCtxDiff = await getFullContextFileDiff(
                    options.repo.localPath,
                    options.repo.remoteUrl ?? 'origin',
                    options.prId,
                    prData,
                    options.filePath,
                    signal,
                );
                if (fullCtxDiff.diff) {
                    return { diff: fullCtxDiff.diff, fullContextUnavailable: false };
                }
                unavailableReason = fullCtxDiff.unavailableReason ?? 'git-diff-failed';
            } else {
                unavailableReason = 'missing-local-path';
            }

            // Fallback: no local clone, no PR detail, or local git produced
            // nothing — serve the degraded hunk diff plus the unavailable reason.
            return { diff: await loadFilePatch(), fullContextUnavailable: true, fullContextUnavailableReason: unavailableReason };
        }

        return { diff: await loadFilePatch() };
    }

    async function loadPullRequestUnifiedDiff(
        options: { workspaceId: string; repoId: string; prId: string; repo: RepoInfo; cacheScopeId: string },
        signal: AbortSignal,
    ): Promise<string> {
        const cfg = await readProvidersConfig(dataDir);
        signal.throwIfAborted();
        const prSvc = await serviceForRepo(options.repo, cfg);
        signal.throwIfAborted();
        const getDiff = prSvc.getDiff?.bind(prSvc);
        if (!getDiff) {
            return '';
        }

        const { content } = await loadPullRequestPatch(options.repo, options.workspaceId, options.prId, cfg,
            () => readCachedRawDiff(options, prSvc, getDiff), signal);
        return content.raw;
    }

    async function loadFileContent(
        options: { repoId: string; prId: string; filePath: string; repo: RepoInfo; cacheScopeId: string },
    ) {
        if (!options.repo.localPath) {
            throw new PullRequestFileContentError('content-unavailable', 'The selected clone has no local path');
        }
        const prSvc = await serviceForRepo(options.repo);
        if (typeof prSvc.getDiff !== 'function') {
            throw new PullRequestFileContentError('content-unavailable', 'The pull request provider cannot load file content');
        }
        const pullRequest = await getCachedPullRequestDetail(
            options.cacheScopeId,
            options.repoId,
            options.prId,
            prSvc.getPullRequest.bind(prSvc),
        );
        const content = await loadPullRequestFileContent({
            repoRoot: options.repo.localPath,
            originId: options.cacheScopeId,
            prId: options.prId,
            filePath: options.filePath,
            pullRequest,
            getProviderDiff: () => prSvc.getDiff!(options.repoId, options.prId),
            readFile: prSvc.getFileBytes ? (filePath, sha) => prSvc.getFileBytes!(options.repoId, filePath, sha) : undefined,
        });
        return content;
    }

    /** The repo and storage scope a pull request of `repoId` is read under. */
    async function readOptions(repoId: string, prId: string, force?: boolean): Promise<PrReadOptions> {
        if (!repoId) {throw new PullRequestRouteError(400, 'repo_id is required');}
        if (!prId) {throw new PullRequestRouteError(400, 'number is required');}
        const repo = await svc.resolveRepo(repoId);
        if (!repo) {throw new PullRequestRouteError(404, `Repo ${repoId} not found`);}
        const storageScope = await resolvePrStorageScopeForRoute(svc, store, repoId, repoId, repo);
        return { repoId, prId, repo, cacheScopeId: storageScope.storageOriginId, ...(force ? { force } : {}) };
    }

    /** The account the server uses for a repo, cached per storage scope; undefined when the provider can't say. */
    async function viewerFor(repoId: string, prId: string) {
        const o = await readOptions(repoId, positiveNumber(prId));
        const cached = viewerCache.get(o.cacheScopeId);
        let viewer = cached && cached.expiresAt > Date.now() ? cached.viewer : undefined;
        if (!viewer) {
            const prSvc = await serviceForRepo(o.repo);
            viewer = await prSvc.getViewer?.().catch(() => undefined);
            if (viewer) {viewerCache.set(o.cacheScopeId, { viewer, expiresAt: Date.now() + VIEWER_TTL_MS });}
        }
        return { viewer, o };
    }

    /** The repo and the storage scope its pull request state (progress, recents, chats) lives under. */
    /**
     * Where a repo's pull request state (chat bindings, review progress, recent
     * PRs) is stored. Reads the registered record only: no git, no provider.
     */
    async function stateScope(repoId: string): Promise<{ storageScope: PullRequestStorageScope }> {
        if (!repoId) {throw new PullRequestRouteError(400, 'repo_id is required');}
        const repo = await svc.resolveRepoRecord(repoId);
        if (!repo) {throw new PullRequestRouteError(404, `Repo ${repoId} not found`);}
        return {
            storageScope: await resolvePullRequestStorageScope({
                workspaceId: repoId, repoId, remoteUrl: repo.remoteUrl, rootPath: repo.localPath, processStore: store,
            }),
        };
    }

    /** Provider reads: auth failures become 401s. */
    async function providerRead<T>(run: () => Promise<T>): Promise<T> {
        try {
            return await run();
        } catch (err) {
            if (!(err instanceof PullRequestRouteError) && isAuthError(err)) {
                throw new PullRequestRouteError(401, err instanceof Error ? err.message : String(err));
            }
            throw err;
        }
    }

    function requireStore<T>(value: T | undefined, what: string): T {
        if (!value) {throw new PullRequestRouteError(503, `${what} are unavailable without a process store`);}
        return value;
    }

    const positiveNumber = (prId: string) => {
        if (!/^\d+$/.test(prId) || Number(prId) <= 0) {throw new PullRequestRouteError(400, 'number must be a positive integer');}
        return prId;
    };

    /**
     * Provider writes: the provider service for the pull request's repo, the
     * write, then the cached reads it changes dropped. Precondition failures
     * answer 409, provider validation 400, missing things 404, auth 401.
     */
    async function providerWrite<T>(
        repoId: string,
        prId: string,
        what: string,
        run: (prSvc: IPullRequestsService, o: PrReadOptions) => Promise<T> | undefined,
        drop: 'none' | 'threads' | 'all',
    ): Promise<T> {
        const o = await readOptions(repoId, positiveNumber(prId));
        const prSvc = await serviceForRepo(o.repo);
        try {
            const pending = run(prSvc, o);
            if (!pending) {throw new PullRequestRouteError(501, `${what} is not supported for this repository`);}
            return await pending;
        } catch (err) {
            if (err instanceof PullRequestRouteError) {throw err;}
            const message = err instanceof Error ? err.message : String(err);
            if (err instanceof PullRequestPreconditionError) {throw new PullRequestRouteError(409, message);}
            const status = (err as { status?: unknown; statusCode?: unknown }).status ?? (err as { statusCode?: unknown }).statusCode
                ?? ((err as { cause?: { statusCode?: unknown } }).cause)?.statusCode;
            if (status === 404) {throw new PullRequestRouteError(404, message);}
            if (status === 400 || status === 422) {throw new PullRequestRouteError(400, message);}
            if (status === 409) {throw new PullRequestRouteError(409, message);}
            if (isAuthError(err)) {throw new PullRequestRouteError(401, message);}
            throw err;
        } finally {
            if (drop !== 'none') {prThreadsCache.delete(makePrSubCacheKey(o.cacheScopeId, prId));}
            if (drop === 'all') {
                clearPrSubCacheEntries(o.cacheScopeId, prId);
                prDetailCache.delete(makePrDetailCacheKey(o.cacheScopeId, prId));
            }
        }
    }

    return {
        threads: async (repoId, prId) => loadPullRequestThreads(await readOptions(repoId, prId)),
        reviewers: async (repoId, prId, force) => loadPullRequestReviewers(await readOptions(repoId, prId, force)),
        commits: async (repoId, prId) => loadPullRequestCommits(await readOptions(repoId, prId)),
        checks: async (repoId, prId, force) => loadPullRequestChecks(await readOptions(repoId, prId, force)),
        // A provider refusal (GitHub's own text) answers 409, and the cached
        // detail is dropped so the next read shows the real auto-merge state.
        setAutoMerge: (repoId, prId, enabled, mergeMethod) => providerWrite(repoId, prId, 'Auto-merge',
            prSvc => prSvc.setAutoMerge?.(repoId, prId, enabled, mergeMethod ? { mergeMethod } : undefined), 'all'),
        async list(repoId, options = {}) {
            if (!repoId) {throw new PullRequestRouteError(400, 'repo_id is required');}
            const { storageScope } = await stateScope(repoId);
            return providerRead(() => listPullRequests({ workspaceId: repoId, repoId, storageScope }, options));
        },
        async get(repoId, prId, force) {
            const o = await readOptions(repoId, positiveNumber(prId), force);
            return providerRead(() => getPullRequestDetail({ repoId, prId, cacheScopeId: o.cacheScopeId, repo: o.repo, force }));
        },
        async diff(repoId, prId, signal = new AbortController().signal) {
            const o = await readOptions(repoId, positiveNumber(prId));
            return providerRead(() => loadPullRequestUnifiedDiff({ workspaceId: repoId, repoId, prId, repo: o.repo, cacheScopeId: o.cacheScopeId }, signal));
        },
        async fileDiff(repoId, prId, filePath, fullContext = false, signal = new AbortController().signal) {
            if (!filePath) {throw new PullRequestRouteError(400, 'path is required');}
            const o = await readOptions(repoId, positiveNumber(prId));
            return providerRead(() => loadPullRequestFileDiff({ workspaceId: repoId, repoId, prId, filePath, repo: o.repo, cacheScopeId: o.cacheScopeId, fullContext }, signal));
        },
        async fileContent(repoId, prId, filePath) {
            if (!filePath) {throw new PullRequestRouteError(400, 'path is required');}
            const o = await readOptions(repoId, positiveNumber(prId));
            return providerRead(() => loadFileContent({ repoId, prId, filePath, repo: o.repo, cacheScopeId: o.cacheScopeId }));
        },
        async listChats(repoId, filter = {}) {
            const { storageScope } = await stateScope(repoId);
            const bindings = requireStore(chatBindings, 'Pull request chats');
            return bindings.list(storageScope.storageOriginId, filter);
        },
        async setChat(repoId, prId, chatId) {
            const { storageScope } = await stateScope(repoId);
            requireStore(chatBindings, 'Pull request chats').set(storageScope.storageOriginId, positiveNumber(prId), chatId);
        },
        async startFreshChat(repoId, prId) {
            const { storageScope } = await stateScope(repoId);
            return requireStore(chatBindings, 'Pull request chats').startFresh(storageScope.storageOriginId, positiveNumber(prId), repoId);
        },
        async getReviewProgress(repoId, prId, headSha) {
            if (!headSha) {throw new PullRequestRouteError(400, 'head_sha is required');}
            const { storageScope } = await stateScope(repoId);
            return requireStore(reviewProgress, 'Review progress').read(repoId, repoId, positiveNumber(prId), headSha, storageScope);
        },
        async saveReviewProgress(repoId, prId, input) {
            const validation = validateReviewProgressInput(input);
            if (!validation.ok) {throw new PullRequestRouteError(400, validation.error);}
            const { storageScope } = await stateScope(repoId);
            return requireStore(reviewProgress, 'Review progress').write(repoId, repoId, positiveNumber(prId), validation.record, undefined, storageScope);
        },
        async listRecent(repoId) {
            const { storageScope } = await stateScope(repoId);
            return requireStore(recentOpened, 'Recently opened pull requests').list(repoId, repoId, storageScope);
        },
        async recordRecent(repoId, input) {
            const validation = validateRecentOpenedPullRequestInput(input);
            if (!validation.ok) {throw new PullRequestRouteError(400, validation.error);}
            const { storageScope } = await stateScope(repoId);
            return requireStore(recentOpened, 'Recently opened pull requests').record(repoId, repoId, validation.entry, undefined, storageScope);
        },
        submitReview: (repoId, prId, input) => providerWrite(repoId, prId, 'Submitting reviews',
            prSvc => prSvc.submitReview?.(repoId, prId, input), 'all'),
        createReviewThread: (repoId, prId, input) => providerWrite(repoId, prId, 'Commenting',
            prSvc => prSvc.createReviewThread?.(repoId, prId, input), 'threads'),
        replyToThread: (repoId, prId, threadId, body) => providerWrite(repoId, prId, 'Replying to threads',
            prSvc => prSvc.replyToThread?.(repoId, prId, threadId, body), 'threads'),
        setThreadResolved: (repoId, prId, threadId, resolved) => providerWrite(repoId, prId, 'Resolving threads',
            prSvc => prSvc.setThreadResolved?.(repoId, prId, threadId, resolved), 'threads'),
        setThreadStatus: (repoId, prId, threadId, status) => providerWrite(repoId, prId, 'Changing thread state',
            prSvc => {
                if (prSvc.setThreadStatus) {return prSvc.setThreadStatus(repoId, prId, threadId, status);}
                if (status !== 'active' && status !== 'resolved') {
                    return Promise.reject(new PullRequestPreconditionError(`This repository's threads can only be resolved or reopened, not set to ${status}`));
                }
                return prSvc.setThreadResolved?.(repoId, prId, threadId, status === 'resolved');
            }, 'threads'),
        setReviewerRequired: (repoId, prId, reviewerId, required) => providerWrite(repoId, prId, 'Changing reviewers',
            prSvc => prSvc.setReviewerRequired?.(repoId, prId, reviewerId, required), 'all'),
        async checkLog(repoId, prId, checkId, tailLines) {
            const o = await readOptions(repoId, positiveNumber(prId));
            const prSvc = await serviceForRepo(o.repo);
            if (typeof prSvc.getCheckLog !== 'function' || typeof prSvc.getChecks !== 'function') {
                throw new PullRequestRouteError(501, 'Check logs are not supported for this repository');
            }
            // The raw provider check (its URL, build id) is needed, so read the list again.
            const checks = await providerRead(() => prSvc.getChecks!(repoId, prId));
            const check = checks.find(c => c.id === checkId);
            if (!check) {throw new PullRequestRouteError(404, `Check ${checkId} not found`);}
            return providerWrite(repoId, prId, 'Check logs', svc => svc.getCheckLog?.(repoId, prId, check, tailLines), 'none');
        },
        viewer: async (repoId, prId) => (await viewerFor(repoId, prId)).viewer,
        async viewerIsAuthor(repoId, prId) {
            const { viewer, o } = await viewerFor(repoId, prId);
            if (!viewer) {return undefined;}
            const pr = await providerRead(() => getPullRequestDetail({ repoId, prId, cacheScopeId: o.cacheScopeId, repo: o.repo }));
            const author = pr.author;
            if (!author) {return undefined;}
            if (viewer.login && author.login) {return viewer.login.toLowerCase() === author.login.toLowerCase();}
            if (viewer.id && author.id) {return viewer.id.toLowerCase() === String(author.id).toLowerCase();}
            return undefined;
        },
        async merge(repoId, prId, input) {
            const o = await readOptions(repoId, positiveNumber(prId), true);
            const pr = await providerRead(() => getPullRequestDetail({ repoId, prId, cacheScopeId: o.cacheScopeId, repo: o.repo, force: true }));
            if (pr.status === 'draft' || pr.isDraft) {throw new PullRequestRouteError(409, `Pull request ${prId} is a draft`);}
            if (pr.status !== 'open') {throw new PullRequestRouteError(409, `Pull request ${prId} is ${pr.status}, not open`);}
            if (pr.mergeability?.state === 'conflicting') {throw new PullRequestRouteError(409, `Pull request ${prId} has merge conflicts`);}
            if (input.expectedHeadSha && pr.headSha && input.expectedHeadSha !== pr.headSha) {
                throw new PullRequestRouteError(409, `Pull request ${prId} head moved to ${pr.headSha}`);
            }
            const result = await providerWrite(repoId, prId, 'Merging', prSvc => prSvc.mergePullRequest?.(repoId, prId, input), 'all');
            clearPrListCache();
            return result;
        },
        async removeRecent(repoId, prNumber) {
            if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {throw new PullRequestRouteError(400, 'number must be a positive integer');}
            const { storageScope } = await stateScope(repoId);
            return requireStore(recentOpened, 'Recently opened pull requests').remove(repoId, repoId, prNumber, storageScope);
        },
    };

}
