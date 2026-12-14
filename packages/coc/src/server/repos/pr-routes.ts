/**
 * Registers /api/origins/:originId/pull-requests/* endpoints.
 * Uses ProviderFactory to resolve the correct adapter per repo.
 * Threads, reviewers, commits, checks and auto-merge are served by
 * PullRequestService over the {@link PullRequestActions} this returns.
 *
 * GET  /api/origins/:originId/pull-requests          — list PRs through an explicit workspace
 * GET  /api/origins/:originId/pull-requests/:prId    — get single PR through an explicit workspace
 * GET  /api/origins/:originId/pull-requests/:prId/diff       — get unified diff through an explicit workspace
 * GET  /api/origins/:originId/pull-requests/:prId/diff/files/:path — get per-file diff through an explicit workspace
 * GET  /api/origins/:originId/pull-requests/:prId/files/:path/content — get both full-text sides through an explicit workspace
 * GET  /api/origins/:originId/pull-requests/recent-opened    — list recently opened PRs
 * POST /api/origins/:originId/pull-requests/recent-opened    — record a recently opened PR
 * DELETE /api/origins/:originId/pull-requests/recent-opened/:prNumber — remove stale recent PR
 * GET  /api/origins/:originId/pull-requests/:prId/review-progress — get reviewer progress
 * PUT  /api/origins/:originId/pull-requests/:prId/review-progress — save reviewer progress
 */

import * as url from 'url';
import type { Route } from '../types';
import { parsePullRequestUrl } from '../triggers/pr-status-fetcher';
import { sendJson, send404, send400, send500, readJsonBody } from '../router';
import { RepoTreeService } from './tree-service';
import {
    ReviewProgressStore,
    validateReviewProgressInput,
} from './review-progress-store';
import {
    RecentOpenedPullRequestStore,
    validateRecentOpenedPullRequestInput,
} from './recent-opened-pr-store';
import { sortPullRequestsByCreatedDesc } from '@plusplusoneplusplus/coc-client';
import { ProviderFactory } from '@plusplusoneplusplus/coc-git-providers';
import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-shared';
import { clearPrReadInflightForTests, readThroughPrCache } from './pr-read-cache';
import type { AdoNoCredentialsSentinel } from '@plusplusoneplusplus/coc-git-providers';
import { readProvidersConfig, type ProvidersFileConfig } from '../providers/providers-config';
import { execGitAsync, gitNetworkEnv, loadComparisonPatch } from '@plusplusoneplusplus/forge';
import { resolveWorkspaceExecutionContext } from '@plusplusoneplusplus/coc-core/platform';
import { AuthError, loadNativeGit, NativeAddonLoadError } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { IPullRequestsService, ProviderPullRequest, ProviderPullRequestAutoMerge, ProviderPullRequestCheck, ProviderPullRequestStatus } from '@plusplusoneplusplus/coc-git-providers';
import {
    resolvePullRequestOriginStorageScope,
    resolvePullRequestStorageScope,
    type PullRequestStorageScope,
    type PullRequestStorageScopeInput,
} from './pr-origin-scope';
import { AccountNotSignedInError, pullRequestsServiceOptions } from '../accounts/accounts-service';
import type { RepoInfo } from './types';
import { loadPullRequestPatch } from './pr-patch';
import { withPatchRequest } from '../routes/api-shared';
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

function parseOptionalScopeValue(
    req: Parameters<Route['handler']>[0],
    body: unknown,
    key: 'workspaceId' | 'repoId',
): string | undefined {
    if (body && typeof body === 'object') {
        const raw = (body as Record<string, unknown>)[key];
        if (typeof raw === 'string' && raw.trim()) {
            return raw.trim();
        }
    }
    const parsed = new URL(req.url ?? '', `http://${req.headers.host ?? 'localhost'}`);
    return parsed.searchParams.get(key)?.trim() || undefined;
}

function parseOriginId(raw: string): string | null {
    const originId = decodeURIComponent(raw).trim();
    return originId || null;
}

interface OriginPrStateScope {
    workspaceId: string;
    repoId: string;
    storageScope: PullRequestStorageScope;
}

interface OriginPrRepoScope extends OriginPrStateScope {
    repo: RepoInfo;
}

type OriginPrRepoScopeResult =
    | { ok: true; value: OriginPrRepoScope }
    | { ok: false; status: 400 | 404; message: string };

async function resolveOriginPrStateScope(
    req: Parameters<Route['handler']>[0],
    body: unknown,
    originId: string,
    processStore?: ProcessStore,
): Promise<OriginPrStateScope> {
    const workspaceId = parseOptionalScopeValue(req, body, 'workspaceId') ?? originId;
    const repoId = parseOptionalScopeValue(req, body, 'repoId') ?? workspaceId;
    return {
        workspaceId,
        repoId,
        storageScope: await resolvePullRequestOriginStorageScope({ originId, processStore }),
    };
}

async function resolveOriginPrRepoScope(
    req: Parameters<Route['handler']>[0],
    body: unknown,
    originId: string,
    svc: RepoTreeService,
    processStore?: ProcessStore,
): Promise<OriginPrRepoScopeResult> {
    const workspaceId = parseOptionalScopeValue(req, body, 'workspaceId');
    if (!workspaceId) {
        return {
            ok: false,
            status: 400,
            message: 'workspaceId is required for provider-backed origin pull request actions',
        };
    }

    const repoId = parseOptionalScopeValue(req, body, 'repoId') ?? undefined;
    return resolveOriginPrRepoScopeForWorkspace(workspaceId, repoId, originId, svc, processStore);
}

/**
 * Req-less variant of {@link resolveOriginPrRepoScope}. Resolves the repo +
 * storage scope from an explicit `workspaceId` (with an optional `repoId`
 * override) instead of parsing them off an HTTP request. Used by headless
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

function sendOriginPrRepoScopeError(
    res: Parameters<Route['handler']>[1],
    result: Extract<OriginPrRepoScopeResult, { ok: false }>,
): void {
    if (result.status === 404) {
        send404(res, result.message);
        return;
    }
    send400(res, result.message);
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

function parsePositiveIntegerPathSegment(raw: string): number | null {
    if (!/^\d+$/.test(raw)) return null;
    const number = Number(raw);
    return Number.isSafeInteger(number) && number > 0 ? number : null;
}

// ============================================================================
// PR list cache (in-memory, 60-min TTL)
// ============================================================================

const PR_LIST_TTL_MS = 60 * 60 * 1000;
const PR_LIST_FETCH_TOP = 100;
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

function sendPullRequestRouteError(res: Parameters<Route['handler']>[1], err: unknown): boolean {
    if (!(err instanceof PullRequestRouteError)) {
        return false;
    }
    if (err.statusCode === 404) {
        send404(res, err.message);
        return true;
    }
    sendJson(res, err.body ?? { error: err.message }, err.statusCode);
    return true;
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

async function refreshPullRequestListCache(
    dataDir: string,
    svc: RepoTreeService,
    repoId: string,
    workspaceId: string,
    cacheScopeId: string,
    status: string,
    scope: 'mine' | 'all',
): Promise<PrCacheEntry> {
    const repo = await svc.resolveRepo(repoId);
    if (!repo) throw new PullRequestRouteError(404, `Repo ${repoId} not found`);
    const cfg = await readProvidersConfig(dataDir);
    const prSvc = await createPullRequestsServiceForRepo(dataDir, repo, cfg);
    let prs = await prSvc.listPullRequests(repoId, { status, top: PR_LIST_FETCH_TOP, scope });
    prs = await enrichPullRequestsWithDiffStats(repoId, prs, prSvc,
        (prId, fetchDiff) => loadPullRequestPatch(repo, workspaceId, prId, cfg, fetchDiff));
    const fetchedAt = Date.now();
    const entry = { data: prs, fetchedAt, expiresAt: fetchedAt + PR_LIST_TTL_MS };
    prListCache.set(makePrCacheKey(cacheScopeId, status, scope), entry);
    return entry;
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

/** Clear all cached PR list entries. Exported for testing. */
export function clearPrListCache(): void {
    prListCache.clear();
}

function getPullRequestProviderId(pr: any): number | string | undefined {
    return pr?.number ?? pr?.id;
}

async function enrichPullRequestsWithDiffStats(
    repoId: string,
    prs: any[],
    prSvc: IPullRequestsService,
    loadPatch: (prId: number | string, fetchDiff: () => Promise<string>) => ReturnType<typeof loadPullRequestPatch>,
): Promise<any[]> {
    const getDiff = prSvc.getDiff?.bind(prSvc);
    if (!getDiff) return prs;

    return Promise.all(prs.map(async pr => {
        try {
            const prId = getPullRequestProviderId(pr);
            if (prId == null) return pr;
            const { summary } = await loadPatch(prId, () => getDiff(repoId, prId));
            return { ...pr, diffStats: {
                additions: summary.additions,
                deletions: summary.deletions,
                changedFiles: summary.filesChanged,
            } };
        } catch (err) {
            rethrowIfAddonUnavailable(err);
            const prId = getPullRequestProviderId(pr);
            console.warn(
                `[pr-list] failed to load diff stats for repo=${repoId} pr=${prId ?? '(unknown)'}: ${err instanceof Error ? err.message : String(err)}`,
            );
            return pr;
        }
    }));
}

// ============================================================================
// PR detail cache (in-memory, 10-min TTL)
// ============================================================================

const PR_DETAIL_TTL_MS = 10 * 60 * 1000;

interface PrDetailCacheEntry {
    data: any;
    expiresAt: number;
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

function buildFetchCandidates(prId: string, prData: ProviderPullRequest, missingBase: boolean, missingHead: boolean): string[] {
    const candidates: string[] = [];
    if (missingBase) {
        pushUnique(candidates, prData.baseSha);
        pushUnique(candidates, prData.targetBranch);
        pushUnique(candidates, prData.targetBranch ? `refs/heads/${prData.targetBranch}` : undefined);
    }

    if (missingHead) {
        pushUnique(candidates, prData.headSha);
        pushUnique(candidates, prData.sourceBranch);
        pushUnique(candidates, prData.sourceBranch ? `refs/heads/${prData.sourceBranch}` : undefined);
        pushUnique(candidates, `refs/pull/${prId}/head`);
    }

    return candidates;
}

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

    const candidates = buildFetchCandidates(prId, prData, missingBase, missingHead);
    for (const candidate of candidates) {
        try {
            await execGitAsync(['fetch', '--no-tags', '--quiet', remote, candidate], localPath, { timeout: 30_000, env: await gitNetworkEnv(localPath) });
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
        prDetailCache.set(makePrDetailCacheKey(cacheScopeId, prId), {
            data: pr,
            expiresAt: Date.now() + PR_DETAIL_TTL_MS,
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
 * Mutates the `routes` array in-place.
 *
 * @param dataDir - CoC data directory (e.g. ~/.coc)
 * @param service - Shared RepoTreeService instance (singleton)
 */
/**
 * Pull request reads and writes for one repo's pull request, as PullRequestService
 * serves them. `repoId` is the workspace (repo) id; errors are
 * {@link PullRequestRouteError}s with an HTTP-like status.
 */
export interface PullRequestActions {
    threads(repoId: string, prId: string): Promise<{ threads: unknown[] }>;
    reviewers(repoId: string, prId: string, force?: boolean): Promise<{ reviewers: unknown[] }>;
    commits(repoId: string, prId: string): Promise<{ commits: unknown[] }>;
    checks(repoId: string, prId: string, force?: boolean): Promise<{ checks: unknown[] }>;
    setAutoMerge(repoId: string, prId: string, enabled: boolean, mergeMethod?: string): Promise<void>;
}

export function registerPrRoutes(
    routes: Route[],
    dataDir: string,
    service?: RepoTreeService,
    store?: ProcessStore,
): PullRequestActions {
    const svc = service ?? new RepoTreeService(dataDir, undefined, store);
    const reviewProgress = store ? new ReviewProgressStore(store.getDatabase(), dataDir) : undefined;
    const recentOpened = store ? new RecentOpenedPullRequestStore(store.getDatabase(), dataDir) : undefined;
    async function sendPullRequestList(
        req: Parameters<Route['handler']>[0],
        res: Parameters<Route['handler']>[1],
        options: {
            workspaceId: string;
            repoId: string;
            storageScope: PullRequestStorageScope;
        },
    ): Promise<void> {
        const query = url.parse(req.url ?? '', true).query;
        const status = typeof query.status === 'string' ? query.status : 'open';
        const requestedScope = typeof query.scope === 'string' ? query.scope : 'mine';
        const providerScope: 'mine' | 'all' = requestedScope === 'all' ? 'all' : 'mine';
        const top = Math.min(+(query.top ?? 25), 100);
        const skip = +(query.skip ?? 0);
        const force = query.force === 'true';
        const cacheScopeId = options.storageScope.storageOriginId;
        const cacheKey = makePrCacheKey(cacheScopeId, status, providerScope);

        let entry: PrCacheEntry;

        const cached = !force ? prListCache.get(cacheKey) : undefined;
        if (force) prListCache.delete(cacheKey);

        if (cached && cached.expiresAt > Date.now()) {
            entry = cached;
        } else {
            entry = await refreshPullRequestListCache(dataDir, svc, options.repoId, options.workspaceId, cacheScopeId, status, providerScope);
        }

        // Fixed order: newest-created first, applied before paging so infinite-scroll
        // page boundaries stay stable.
        const pool = sortPullRequestsByCreatedDesc(entry.data);
        let page = pool.slice(skip, skip + top);

        if (typeof query.author === 'string' && query.author) {
            const authorFilter = query.author.toLowerCase();
            page = page.filter((pr: any) =>
                pr.author?.displayName?.toLowerCase().includes(authorFilter) ||
                pr.author?.id?.toLowerCase().includes(authorFilter),
            );
        }
        if (typeof query.search === 'string' && query.search) {
            const searchFilter = query.search.toLowerCase();
            page = page.filter((pr: any) => pr.title.toLowerCase().includes(searchFilter));
        }

        sendJson(res, { pullRequests: page, total: page.length, fetchedAt: entry.fetchedAt });
    }

    async function sendPullRequestDetail(
        req: Parameters<Route['handler']>[0],
        res: Parameters<Route['handler']>[1],
        options: {
            repoId: string;
            prId: string;
            cacheScopeId: string;
            repo?: RepoInfo;
        },
    ): Promise<void> {
        const query = url.parse(req.url ?? '', true).query;
        const force = query.force === 'true';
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
        sendJson(res, pr);
    }

    const serviceForRepo = (repo: RepoInfo, cfg?: ProvidersFileConfig) =>
        createPullRequestsServiceForRepo(dataDir, repo, cfg);

    function sendProviderBackedPrRouteError(res: Parameters<Route['handler']>[1], err: unknown): void {
        if (sendPullRequestRouteError(res, err)) return;
        if (err instanceof Error && (err.message.includes('not found') || err.message.includes('404'))) {
            send404(res, err.message);
        } else if (isAuthError(err)) {
            sendJson(res, { error: err instanceof Error ? err.message : String(err) }, 401);
        } else {
            send500(res, err instanceof Error ? err.message : String(err));
        }
    }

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
        return await readThroughPrCache({
            cache: prChecksCache,
            key: cacheKey,
            label: 'pr-checks-cache',
            ttlMs: PR_CHECKS_TTL_MS,
            force: options.force,
            load: async () => {
                const prSvc = await serviceForRepo(options.repo);
                return { checks: typeof prSvc.getChecks === 'function' ? await prSvc.getChecks(options.repoId, options.prId) : [] };
            },
        }) as { checks: unknown[] };
    }

    async function loadPullRequestFileDiff(
        req: Parameters<Route['handler']>[0],
        options: { workspaceId: string; repoId: string; prId: string; filePath: string; repo: RepoInfo; cacheScopeId: string },
        signal: AbortSignal,
    ) {
        const query = url.parse(req.url ?? '', true).query;
        const fullContext = query.fullContext === 'true';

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
                () => getDiff(options.repoId, options.prId), signal);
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
            () => getDiff(options.repoId, options.prId), signal);
        return content.raw;
    }

    async function sendPullRequestFileContent(
        res: Parameters<Route['handler']>[1],
        options: { repoId: string; prId: string; filePath: string; repo: RepoInfo; cacheScopeId: string },
    ): Promise<void> {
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
        sendJson(res, content);
    }

    // -- Origin-scoped recent PRs ---------------------------------------------

    routes.push({
        method: 'GET',
        pattern: /^\/api\/origins\/([^/]+)\/pull-requests\/recent-opened$/,
        handler: async (req, res, match) => {
            try {
                const originId = parseOriginId(match![1]);
                if (!originId) return send400(res, 'originId must be a non-empty string');
                const { workspaceId, repoId, storageScope } = await resolveOriginPrStateScope(req, undefined, originId, store);
                if (!recentOpened) return send500(res, 'Recently opened pull requests are unavailable without a process store');
                const entries = recentOpened.list(workspaceId, repoId, storageScope);
                return sendJson(res, { entries });
            } catch (err) {
                send500(res, err instanceof Error ? err.message : String(err));
            }
        },
    });

    routes.push({
        method: 'POST',
        pattern: /^\/api\/origins\/([^/]+)\/pull-requests\/recent-opened$/,
        handler: async (req, res, match) => {
            try {
                const originId = parseOriginId(match![1]);
                if (!originId) return send400(res, 'originId must be a non-empty string');

                let raw: unknown;
                try {
                    raw = await readJsonBody<unknown>(req);
                } catch {
                    return send400(res, 'Invalid JSON body');
                }

                const validation = validateRecentOpenedPullRequestInput(raw);
                if (!validation.ok) {
                    return send400(res, validation.error);
                }

                const { workspaceId, repoId, storageScope } = await resolveOriginPrStateScope(req, raw, originId, store);
                if (!recentOpened) return send500(res, 'Recently opened pull requests are unavailable without a process store');
                const entries = recentOpened.record(workspaceId, repoId, validation.entry, undefined, storageScope);
                return sendJson(res, { entries });
            } catch (err) {
                send500(res, err instanceof Error ? err.message : String(err));
            }
        },
    });

    routes.push({
        method: 'DELETE',
        pattern: /^\/api\/origins\/([^/]+)\/pull-requests\/recent-opened\/([^/]+)$/,
        handler: async (req, res, match) => {
            try {
                const originId = parseOriginId(match![1]);
                if (!originId) return send400(res, 'originId must be a non-empty string');
                const rawPrNumber = decodeURIComponent(match![2]);
                const prNumber = parsePositiveIntegerPathSegment(rawPrNumber);
                if (prNumber === null) {
                    return send400(res, 'prNumber must be a positive integer');
                }

                const { workspaceId, repoId, storageScope } = await resolveOriginPrStateScope(req, undefined, originId, store);
                if (!recentOpened) return send500(res, 'Recently opened pull requests are unavailable without a process store');
                const entries = recentOpened.remove(workspaceId, repoId, prNumber, storageScope);
                return sendJson(res, { entries });
            } catch (err) {
                send500(res, err instanceof Error ? err.message : String(err));
            }
        },
    });

    // -- Origin-scoped review progress ----------------------------------------

    routes.push({
        method: 'GET',
        pattern: /^\/api\/origins\/([^/]+)\/pull-requests\/([^/]+)\/review-progress$/,
        handler: async (req, res, match) => {
            try {
                const originId = parseOriginId(match![1]);
                if (!originId) return send400(res, 'originId must be a non-empty string');
                const prId = decodeURIComponent(match![2]);
                const parsed = new URL(req.url ?? '', `http://${req.headers.host ?? 'localhost'}`);
                const headSha = parsed.searchParams.get('headSha');
                if (!headSha) {
                    return send400(res, 'Missing required query parameter: headSha');
                }

                if (!reviewProgress) return send500(res, 'Review progress is unavailable without a process store');
                const { workspaceId, repoId, storageScope } = await resolveOriginPrStateScope(req, undefined, originId, store);
                const record = reviewProgress.read(workspaceId, repoId, prId, headSha, storageScope);
                return sendJson(res, record);
            } catch (err) {
                send500(res, err instanceof Error ? err.message : String(err));
            }
        },
    });

    routes.push({
        method: 'PUT',
        pattern: /^\/api\/origins\/([^/]+)\/pull-requests\/([^/]+)\/review-progress$/,
        handler: async (req, res, match) => {
            try {
                const originId = parseOriginId(match![1]);
                if (!originId) return send400(res, 'originId must be a non-empty string');
                const prId = decodeURIComponent(match![2]);

                let raw: unknown;
                try {
                    raw = await readJsonBody<unknown>(req);
                } catch {
                    return send400(res, 'Invalid JSON body');
                }

                const validation = validateReviewProgressInput(raw);
                if (!validation.ok) {
                    return send400(res, validation.error);
                }

                if (!reviewProgress) return send500(res, 'Review progress is unavailable without a process store');
                const { workspaceId, repoId, storageScope } = await resolveOriginPrStateScope(req, raw, originId, store);
                const stored = reviewProgress.write(
                    workspaceId,
                    repoId,
                    prId,
                    validation.record,
                    undefined,
                    storageScope,
                );
                return sendJson(res, stored);
            } catch (err) {
                send500(res, err instanceof Error ? err.message : String(err));
            }
        },
    });

    // -- Origin-scoped provider PR subresources -------------------------------
    // Threads, reviewers, commits, checks and auto-merge go over PullRequestService
    // (the returned PullRequestActions); the file and diff routes stay for now.

    routes.push({
        method: 'GET',
        pattern: /^\/api\/origins\/([^/]+)\/pull-requests\/([^/]+)\/files\/(.+)\/content$/,
        handler: async (req, res, match) => {
            try {
                const originId = parseOriginId(match![1]);
                if (!originId) return send400(res, 'originId must be a non-empty string');
                const prId = decodeURIComponent(match![2]);
                const filePath = decodeURIComponent(match![3]);
                const scopeResult = await resolveOriginPrRepoScope(req, undefined, originId, svc, store);
                if (!scopeResult.ok) return sendOriginPrRepoScopeError(res, scopeResult);
                const { repoId, repo, storageScope } = scopeResult.value;
                await sendPullRequestFileContent(res, {
                    repoId,
                    prId,
                    filePath,
                    repo,
                    cacheScopeId: storageScope.storageOriginId,
                });
            } catch (err) {
                if (err instanceof PullRequestFileContentError) {
                    return sendJson(res, { error: err.message, code: err.code }, 502);
                }
                sendProviderBackedPrRouteError(res, err);
            }
        },
    });

    routes.push({
        method: 'GET',
        pattern: /^\/api\/origins\/([^/]+)\/pull-requests\/([^/]+)\/diff\/files\/(.+)$/,
        handler: (req, res, match) => withPatchRequest(req, res, async signal => {
            try {
                const originId = parseOriginId(match![1]);
                if (!originId) return send400(res, 'originId must be a non-empty string');
                const prId = decodeURIComponent(match![2]);
                const filePath = decodeURIComponent(match![3]);
                const scopeResult = await resolveOriginPrRepoScope(req, undefined, originId, svc, store);
                signal.throwIfAborted();
                if (!scopeResult.ok) return sendOriginPrRepoScopeError(res, scopeResult);
                const { workspaceId, repoId, repo, storageScope } = scopeResult.value;
                const result = await loadPullRequestFileDiff(req, {
                    workspaceId,
                    repoId,
                    prId,
                    filePath,
                    repo,
                    cacheScopeId: storageScope.storageOriginId,
                }, signal);
                signal.throwIfAborted();
                sendJson(res, result);
            } catch (err) {
                signal.throwIfAborted();
                sendProviderBackedPrRouteError(res, err);
            }
        }),
    });

    routes.push({
        method: 'GET',
        pattern: /^\/api\/origins\/([^/]+)\/pull-requests\/([^/]+)\/diff$/,
        handler: (req, res, match) => withPatchRequest(req, res, async signal => {
            try {
                const originId = parseOriginId(match![1]);
                if (!originId) return send400(res, 'originId must be a non-empty string');
                const prId = decodeURIComponent(match![2]);
                const scopeResult = await resolveOriginPrRepoScope(req, undefined, originId, svc, store);
                signal.throwIfAborted();
                if (!scopeResult.ok) return sendOriginPrRepoScopeError(res, scopeResult);
                const { workspaceId, repoId, repo, storageScope } = scopeResult.value;
                const diff = await loadPullRequestUnifiedDiff({
                    workspaceId,
                    repoId,
                    prId,
                    repo,
                    cacheScopeId: storageScope.storageOriginId,
                }, signal);
                signal.throwIfAborted();
                res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end(diff);
            } catch (err) {
                signal.throwIfAborted();
                sendProviderBackedPrRouteError(res, err);
            }
        }),
    });

    // -- Origin-scoped provider PR list/detail ---------------------------------

    routes.push({
        method: 'GET',
        pattern: /^\/api\/origins\/([^/]+)\/pull-requests$/,
        handler: async (req, res, match) => {
            try {
                const originId = parseOriginId(match![1]);
                if (!originId) return send400(res, 'originId must be a non-empty string');

                const scopeResult = await resolveOriginPrRepoScope(req, undefined, originId, svc, store);
                if (!scopeResult.ok) return sendOriginPrRepoScopeError(res, scopeResult);
                const { workspaceId, repoId, storageScope } = scopeResult.value;

                await sendPullRequestList(req, res, { workspaceId, repoId, storageScope });
            } catch (err) {
                if (sendPullRequestRouteError(res, err)) return;
                if (isAuthError(err)) {
                    sendJson(res, { error: err instanceof Error ? err.message : String(err) }, 401);
                } else {
                    send500(res, err instanceof Error ? err.message : String(err));
                }
            }
        },
    });

    routes.push({
        method: 'GET',
        pattern: /^\/api\/origins\/([^/]+)\/pull-requests\/([^/]+)$/,
        handler: async (req, res, match) => {
            try {
                const originId = parseOriginId(match![1]);
                if (!originId) return send400(res, 'originId must be a non-empty string');

                const prId = decodeURIComponent(match![2]);
                const scopeResult = await resolveOriginPrRepoScope(req, undefined, originId, svc, store);
                if (!scopeResult.ok) return sendOriginPrRepoScopeError(res, scopeResult);
                const { repoId, repo, storageScope } = scopeResult.value;

                await sendPullRequestDetail(req, res, {
                    repoId,
                    prId,
                    cacheScopeId: storageScope.storageOriginId,
                    repo,
                });
            } catch (err) {
                if (sendPullRequestRouteError(res, err)) return;
                if (err instanceof Error && (err.message.includes('not found') || err.message.includes('404'))) {
                    send404(res, err.message);
                } else if (isAuthError(err)) {
                    sendJson(res, { error: err instanceof Error ? err.message : String(err) }, 401);
                } else {
                    send500(res, err instanceof Error ? err.message : String(err));
                }
            }
        },
    });


    /** The repo and storage scope a pull request of `repoId` is read under. */
    async function readOptions(repoId: string, prId: string, force?: boolean): Promise<PrReadOptions> {
        if (!repoId) {throw new PullRequestRouteError(400, 'repo_id is required');}
        if (!prId) {throw new PullRequestRouteError(400, 'number is required');}
        const repo = await svc.resolveRepo(repoId);
        if (!repo) {throw new PullRequestRouteError(404, `Repo ${repoId} not found`);}
        const storageScope = await resolvePrStorageScopeForRoute(svc, store, repoId, repoId, repo);
        return { repoId, prId, repo, cacheScopeId: storageScope.storageOriginId, ...(force ? { force } : {}) };
    }

    return {
        threads: async (repoId, prId) => loadPullRequestThreads(await readOptions(repoId, prId)),
        reviewers: async (repoId, prId, force) => loadPullRequestReviewers(await readOptions(repoId, prId, force)),
        commits: async (repoId, prId) => loadPullRequestCommits(await readOptions(repoId, prId)),
        checks: async (repoId, prId, force) => loadPullRequestChecks(await readOptions(repoId, prId, force)),
        async setAutoMerge(repoId, prId, enabled, mergeMethod) {
            const { repo } = await readOptions(repoId, prId);
            const prSvc = await serviceForRepo(repo);
            if (typeof prSvc.setAutoMerge !== 'function') {
                throw new PullRequestRouteError(501, 'Auto-merge is not supported for this repository');
            }
            await prSvc.setAutoMerge(repoId, prId, enabled, mergeMethod ? { mergeMethod } : undefined);
        },
    };

}
