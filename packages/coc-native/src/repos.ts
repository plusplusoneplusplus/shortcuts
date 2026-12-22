/**
 * coc's `server/repos` state in Rust (`rust/core/src/repos`):
 *
 * - The pull request panel's review progress (`review-progress`) and
 *   "Recently opened" list (`recent-opened-prs`), JSON records in the shared
 *   `documents` table, with their input validation and storage-scope keys.
 * - `repoInfoFromWorkspace`: a registered repo's `RepoInfo` with its head sha
 *   and origin URL read from git, shared and reused per root for
 *   {@link REPO_GIT_INFO_TTL_MS}.
 *
 * Records cross the boundary as the stored JSON text, so callers get exactly
 * what was stored (including fields older versions wrote).
 */

import { observed } from './observe';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

/** Cap on the number of file paths persisted per set to keep payloads bounded. */
export const MAX_FILES_PER_SET = 5000;
/** Cap on individual file path length to avoid runaway payloads. */
export const MAX_FILE_PATH_LENGTH = 4096;
export const MAX_RECENT_OPENED_PULL_REQUESTS = 10;
export const MAX_RECENT_PR_TITLE_LENGTH = 500;
export const MAX_RECENT_PR_WEB_URL_LENGTH = 2048;
/** How long a repo's head sha and origin URL from git are reused. */
export const REPO_GIT_INFO_TTL_MS = 15_000;

/**
 * Where a PR's state is stored: `{ storageOriginId }` or a bare origin id
 * (keyed by PR id, shared by every clone of the origin); otherwise the
 * workspace id with `[repoId, pr]` keys.
 */
export type PullRequestStorageScopeInput = { storageOriginId?: string } | string | undefined;

/** Persisted PR review-progress payload. */
export interface ReviewProgressRecord {
    repoId: string;
    prId: string;
    headSha: string;
    reviewedFiles: string[];
    visitedFiles: string[];
    lastSelectedFile: string | null;
    updatedAt: string;
}

export interface ReviewProgressWrite {
    headSha: string;
    reviewedFiles: string[];
    visitedFiles: string[];
    lastSelectedFile: string | null;
}

export type ReviewProgressValidation =
    | { ok: true; record: ReviewProgressWrite }
    | { ok: false; error: string };

export interface RecentOpenedPullRequestEntry {
    workspaceId: string;
    repoId: string;
    number: number;
    title: string;
    webUrl?: string;
    openedAt: string;
}

export type RecentOpenedPullRequestValidation =
    | { ok: true; entry: { number: number; title: string; webUrl?: string } }
    | { ok: false; error: string };

/** The exact addon slice this module requires. */
export interface NativeReposAddon {
    NativePrReviewStateHandle: typeof Bindings.NativePrReviewStateHandle;
    validateReviewProgressInput: typeof Bindings.validateReviewProgressInput;
    validateRecentOpenedPullRequestInput: typeof Bindings.validateRecentOpenedPullRequestInput;
    emptyReviewProgressJson: typeof Bindings.emptyReviewProgressJson;
    repoInfoFromWorkspace: typeof Bindings.repoInfoFromWorkspace;
    clearRepoGitInfoCache: typeof Bindings.clearRepoGitInfoCache;
}

function isReposAddon(addon: unknown): addon is NativeReposAddon {
    const a = addon as Partial<NativeReposAddon> | null;
    return typeof a?.NativePrReviewStateHandle === 'function'
        && typeof a.validateReviewProgressInput === 'function'
        && typeof a.validateRecentOpenedPullRequestInput === 'function'
        && typeof a.emptyReviewProgressJson === 'function'
        && typeof a.repoInfoFromWorkspace === 'function'
        && typeof a.clearRepoGitInfoCache === 'function';
}

/** Throws {@link NativeAddonLoadError} for a missing, unloadable or capability-stale binary. */
export function loadNativeRepos(): NativeReposAddon {
    const addon = loadNativeAddon();
    if (isReposAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the repos state.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** `JSON.stringify` of a request body (`undefined` reads as `null`, as both fail alike). */
function bodyJson(input: unknown): string {
    return input === undefined ? 'null' : JSON.stringify(input);
}

/** An out-of-range clock throws what `toISOString` threw. */
function withTimeError<T>(operation: () => T): T {
    try {
        return withSqliteError(operation);
    } catch (error) {
        if (error instanceof Error && error.message === 'Invalid time value') throw new RangeError(error.message);
        throw error;
    }
}

/**
 * Validate caller-provided progress input. Coerces missing optionals to
 * sensible defaults; rejects malformed payloads.
 */
export function validateReviewProgressInput(input: unknown): ReviewProgressValidation {
    return JSON.parse(loadNativeRepos().validateReviewProgressInput(bodyJson(input))) as ReviewProgressValidation;
}

/** Validate a "Recently opened" entry: a positive PR number, a title and an optional http(s) URL. */
export function validateRecentOpenedPullRequestInput(input: unknown): RecentOpenedPullRequestValidation {
    const result = JSON.parse(loadNativeRepos().validateRecentOpenedPullRequestInput(bodyJson(input))) as RecentOpenedPullRequestValidation;
    // The TypeScript answered `webUrl: undefined` when there was none.
    if (result.ok && !('webUrl' in result.entry)) result.entry.webUrl = undefined;
    return result;
}

/** Empty record shape returned when no progress is stored or the head moved. */
export function emptyReviewProgress(repoId: string, prId: string, headSha: string): ReviewProgressRecord {
    return JSON.parse(loadNativeRepos().emptyReviewProgressJson(repoId, prId, headSha)) as ReviewProgressRecord;
}

function handle(db: NativeDatabase): Bindings.NativePrReviewStateHandle {
    const databaseHandle = nativeDatabaseHandle(db);
    return withSqliteError(() => observed(new (loadNativeRepos().NativePrReviewStateHandle)(databaseHandle), 'repos'));
}

/**
 * PR popout reviewer progress: one record per (storage scope, pr). A reader
 * asking for another headSha gets an empty record, so PR head churn never
 * causes "phantom reviewed" rows.
 */
export class ReviewProgressStore {
    private readonly handle: Bindings.NativePrReviewStateHandle;

    constructor(db: NativeDatabase) {
        this.handle = handle(db);
    }

    /** The progress for a PR when its stored headSha matches `headSha`; otherwise an empty record. */
    read(workspaceId: string, repoId: string, prId: string, headSha: string, scope?: PullRequestStorageScopeInput): ReviewProgressRecord {
        return JSON.parse(withTimeError(() => this.handle.readReviewProgress(workspaceId, repoId, prId, headSha, scope))) as ReviewProgressRecord;
    }

    write(
        workspaceId: string,
        repoId: string,
        prId: string,
        record: ReviewProgressWrite,
        options?: { updatedAt?: string },
        scope?: PullRequestStorageScopeInput,
    ): ReviewProgressRecord {
        const write = { ...record, lastSelectedFile: record.lastSelectedFile ?? undefined };
        return JSON.parse(withTimeError(() => this.handle.writeReviewProgress(
            workspaceId, repoId, prId, write, options?.updatedAt, Date.now(), scope))) as ReviewProgressRecord;
    }
}

/**
 * The Pull Requests tab's "Recently opened" list: one record per PR, each
 * scope keeping its newest {@link MAX_RECENT_OPENED_PULL_REQUESTS}.
 */
export class RecentOpenedPullRequestStore {
    private readonly handle: Bindings.NativePrReviewStateHandle;

    constructor(db: NativeDatabase) {
        this.handle = handle(db);
    }

    list(workspaceId: string, repoId: string, scope?: PullRequestStorageScopeInput): RecentOpenedPullRequestEntry[] {
        return JSON.parse(withTimeError(() => this.handle.listRecentOpened(workspaceId, repoId, scope))) as RecentOpenedPullRequestEntry[];
    }

    /**
     * Record (or move to the top) a PR. Without `openedAt` it is now, or 1 ms
     * after the scope's newest entry when the clock has not moved past it.
     */
    record(
        workspaceId: string,
        repoId: string,
        entry: { number: number; title: string; webUrl?: string },
        options?: { openedAt?: string },
        scope?: PullRequestStorageScopeInput,
    ): RecentOpenedPullRequestEntry[] {
        return JSON.parse(withTimeError(() => this.handle.recordRecentOpened(
            workspaceId, repoId, entry, options?.openedAt, Date.now(), scope))) as RecentOpenedPullRequestEntry[];
    }

    remove(workspaceId: string, repoId: string, number: number, scope?: PullRequestStorageScopeInput): RecentOpenedPullRequestEntry[] {
        return JSON.parse(withTimeError(() => this.handle.removeRecentOpened(workspaceId, repoId, number, scope))) as RecentOpenedPullRequestEntry[];
    }
}

/** The workspace fields a `RepoInfo` is built from. */
export interface RepoInfoWorkspace {
    id: string;
    name: string;
    rootPath: string;
    remoteUrl?: string | null;
}

/** The REST `RepoInfo` built from a workspace. */
export interface NativeRepoInfo {
    id: string;
    name: string;
    localPath: string;
    headSha: string;
    clonedAt: string;
    remoteUrl?: string;
}

/**
 * Build a RepoInfo from a workspace: its head sha and origin URL from git
 * (`''` / absent when git cannot say; a stored remote wins), shared by
 * concurrent callers and reused per root for {@link REPO_GIT_INFO_TTL_MS}.
 */
export function repoInfoFromWorkspace(workspace: RepoInfoWorkspace): Promise<NativeRepoInfo> {
    const { id, name, rootPath, remoteUrl } = workspace;
    return loadNativeRepos().repoInfoFromWorkspace({ id, name, rootPath, remoteUrl: remoteUrl ?? undefined }, Date.now()) as Promise<NativeRepoInfo>;
}

/** Forget cached repo git info (tests). */
export function clearRepoGitInfoCache(): void {
    loadNativeRepos().clearRepoGitInfoCache();
}
