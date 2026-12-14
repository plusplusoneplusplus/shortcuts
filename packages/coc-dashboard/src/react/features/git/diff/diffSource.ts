import type { DiffCommentContext } from '../../../../comments/diff-comment-types';
import { getCocClientForWorkspace, requestForWorkspace, resolveCloneRoute, lookupCloneBaseUrl } from '../../../repos/cloneRegistry';
import type { GitFileDiffContentResponse, GitRangeBaseMode } from '@plusplusoneplusplus/coc-client';
import type { DiffSelectionRef } from '../../chat/sessionContextDrag';
import { prReads } from '../../../api/pullRequests';

/**
 * Result of fetching a diff, including truncation metadata.
 * Mirrors the server response shape from truncateDiffIfNeeded().
 */
export interface DiffFetchResult {
    diff: string;
    truncated: boolean;
    totalLines: number;
    /**
     * True when the caller requested a full-file-context diff but the server
     * could not produce one after loading/fetching PR commits. The diff field
     * will contain the normal hunk-only diff as a fallback.
     */
    fullContextUnavailable?: boolean;
}

/**
 * Props needed to render CommitChatPanel, minus onClose (UI concern).
 * Undefined when AI chat is not available for this source.
 */
export interface ChatAvailability {
    workspaceId: string;
    commitHash: string;
    commitMessage?: string;
}

/**
 * Context identifiers for PR-level AI chat in the pop-out window.
 * The AI uses these to determine what to read — no diff content in the prompt.
 */
export interface PrChatContext {
    workspaceId: string;
    prId: string;
    /** Currently selected file in the pop-out (may be null if no file selected). */
    filePath?: string;
}

/** Payload workspace stays raw; this optional target pins the concrete transport. */
export function getGitReviewClient(workspaceId: string, routingTarget?: string | null) {
    const target = routingTarget === undefined ? workspaceId : routingTarget;
    if (routingTarget !== undefined && resolveCloneRoute(target).kind === 'unresolved-remote') throw new Error('Git review owner is unavailable');
    return getCocClientForWorkspace(target);
}

export interface DiffFetchOptions {
    full?: boolean;
    fullContext?: boolean;
    signal?: AbortSignal;
}

export interface DiffSource {
    /** Immutable sides for whole-file context dragged from the changed-files navigator. */
    readonly fileContextRefs?: { baseRef: string; headRef: string };
    readonly routingTarget?: string | null;
    /** Human-readable label, e.g. "Commit abc1234" or "Branch diff". */
    readonly label: string;
    /** Short revision for compact cues, e.g. "abc1234"; absent when there is none. */
    readonly shortRef?: string;

    /**
     * Load one file's diff. `full` bypasses server truncation (sources with
     * `supportsTruncation`); `fullContext` asks for whole-file context (sources
     * with `supportsFullContext`). Callers go through {@link loadSourceFileDiff},
     * which caches the result.
     */
    fetchFileDiff(filePath: string, options?: DiffFetchOptions): Promise<DiffFetchResult>;

    /**
     * Load both full-text sides of one file for editor-backed rendering.
     * Optional so patch-only sources continue to use the classic viewer.
     */
    fetchFileContent?(filePath: string): Promise<GitFileDiffContentResponse>;
    /**
     * Local commits and branch ranges may expose their new side as the real
     * document (full language server) when the server confirms it equals the
     * clean working copy. PR sources never set it.
     */
    readonly supportsWorkingCopyLanguage?: boolean;
    /**
     * Local commit/range reviews offer best-effort current-code definitions on
     * ref-backed sides. PR sources never set it.
     */
    readonly supportsCurrentCodeDefinitions?: boolean;

    /** The UI may offer a toggle from hunk-only to full-file context. */
    readonly supportsFullContext?: boolean;

    /** The combined (all-files) unified diff, when the source has one. */
    fetchFullDiff?(signal?: AbortSignal): Promise<string>;

    commentContext(filePath: string): DiffCommentContext;

    /**
     * Ordered file paths for cross-file navigation.
     * Populated from props (branch-range) or lazy-fetched (commit).
     * Empty array when the list is not yet available.
     */
    readonly files: string[];

    /**
     * When non-null, the source supports an AI chat side-panel.
     * The returned object contains the props needed to render CommitChatPanel
     * (minus the onClose callback, which is a UI concern).
     */
    readonly chat: ChatAvailability | null;

    /**
     * Whether this source supports diff truncation (server returns truncated flag).
     * Commit diffs via useCachedDiff ignore truncation; branch-range respects it.
     */
    readonly supportsTruncation: boolean;

    /**
     * Cache key prefix for this source, used to build module-level cache keys.
     * E.g. "commit:<hash>" or "branch-range".
     */
    readonly cacheKey: string;

    /**
     * Lazy-fetch the ordered file list for this source.
     * Used by FileDiffPanel when `files` is empty (e.g. commit sources
     * where the file list isn't known at construction time).
     */
    fetchFileList?(): Promise<string[]>;

    /**
     * The ref a dragged diff selection names in chat context. Absent when the
     * source does not support dragging selections into chat.
     */
    readonly diffSelectionRef?: DiffSelectionRef;
}

export function createCommitDiffSource(
    workspaceId: string,
    hash: string,
    options?: {
        commit?: { subject?: string };
        files?: string[];
        routingTarget?: string | null;
        /** Older path per file this commit renamed, so its patch pairs both sides. */
        renames?: Readonly<Record<string, string>>;
    },
): DiffSource {
    const shortHash = hash.slice(0, 7);
    const client = () => getGitReviewClient(workspaceId, options?.routingTarget);
    return {
        routingTarget: options?.routingTarget,
        supportsWorkingCopyLanguage: true,
        supportsCurrentCodeDefinitions: true,
        label: `Commit ${shortHash}`,
        shortRef: shortHash,

        fetchFileDiff(filePath: string, fetchOptions?: DiffFetchOptions): Promise<DiffFetchResult> {
            const base = getCocClientForWorkspace(workspaceId).git.commitFileDiffPath(workspaceId, hash, filePath);
            const oldPath = options?.renames?.[filePath];
            const query = [fetchOptions?.full && 'full=true', oldPath && `oldPath=${encodeURIComponent(oldPath)}`].filter(Boolean).join('&');
            return fetchDiffUrl(routeOf(workspaceId, options?.routingTarget), query ? `${base}?${query}` : base, fetchOptions?.signal);
        },

        fetchFileContent(filePath: string): Promise<GitFileDiffContentResponse> {
            return client().git.getCommitFileDiffContent(workspaceId, hash, filePath);
        },

        async fetchFullDiff(signal?: AbortSignal): Promise<string> {
            const url = getCocClientForWorkspace(workspaceId).git.commitDiffPath(workspaceId, hash);
            return (await fetchDiffUrl(routeOf(workspaceId, options?.routingTarget), url, signal)).diff;
        },

        commentContext(filePath: string): DiffCommentContext {
            return {
                repositoryId: workspaceId,
                filePath,
                oldRef: `${hash}^`,
                newRef: hash,
            };
        },

        files: options?.files ?? [],

        chat: {
            workspaceId,
            commitHash: hash,
            commitMessage: options?.commit?.subject,
        },

        supportsTruncation: false,

        cacheKey: `commit:${hash}`,

        async fetchFileList(): Promise<string[]> {
            const data = await client().git.listCommitFiles(workspaceId, hash);
            return (data.files ?? []).map(f => f.path).sort();
        },

        diffSelectionRef: { type: 'commit', commitHash: hash },
        fileContextRefs: { baseRef: `${hash}^`, headRef: hash },
    };
}

export function createBranchRangeDiffSource(
    workspaceId: string,
    options?: {
        files?: string[];
        /** Comparison base; 'upstream' diffs against @{upstream} (unpushed only). */
        baseMode?: GitRangeBaseMode;
        routingTarget?: string | null;
        /** Resolved revision identity prevents mutable range cache reuse. */
        revision?: string;
        /** Resolved range refs; enables dragging diff selections into chat. */
        range?: { baseRef: string; headRef: string; mergeBase?: string; baseSha?: string; headSha?: string };
    },
): DiffSource {
    const baseMode = options?.baseMode ?? 'default-branch';
    const range = options?.range;
    const client = () => getGitReviewClient(workspaceId, options?.routingTarget);
    return {
        routingTarget: options?.routingTarget,
        supportsWorkingCopyLanguage: true,
        supportsCurrentCodeDefinitions: true,
        ...(range ? { fileContextRefs: { baseRef: range.mergeBase ?? range.baseSha ?? range.baseRef, headRef: range.headSha ?? range.headRef } } : {}),
        ...(range ? { diffSelectionRef: { type: 'range' as const, baseRef: range.baseRef, headRef: range.headRef } } : {}),

        label: baseMode === 'upstream' ? 'Unpushed diff' : 'Branch diff',
        ...(range?.headSha ? { shortRef: range.headSha.slice(0, 7) } : {}),

        fetchFileDiff(filePath: string, fetchOptions?: DiffFetchOptions): Promise<DiffFetchResult> {
            const path = getCocClientForWorkspace(workspaceId).git.branchRangeFileDiffPath(workspaceId, filePath);
            const params = new URLSearchParams();
            if (fetchOptions?.full) params.set('full', 'true');
            if (baseMode === 'upstream') params.set('base', 'upstream');
            if (options?.revision) params.set('reviewRevision', options.revision);
            const qs = params.toString();
            return fetchDiffUrl(routeOf(workspaceId, options?.routingTarget), qs ? `${path}?${qs}` : path, fetchOptions?.signal);
        },

        fetchFileContent(filePath: string): Promise<GitFileDiffContentResponse> {
            return client().git.getBranchRangeFileDiffContent(
                workspaceId,
                filePath,
                { base: baseMode },
            );
        },

        commentContext(filePath: string): DiffCommentContext {
            return {
                repositoryId: workspaceId,
                filePath,
                oldRef: 'branch-base',
                newRef: 'branch-head',
            };
        },

        files: options?.files ?? [],

        chat: null,

        supportsTruncation: true,

        cacheKey: `branch-range:${baseMode}${options?.revision ? `:${options.revision}` : ''}`,
    };
}

/** The clone a source's requests go to: its routing target when set, else its workspace. */
function routeOf(workspaceId: string, routingTarget: string | null | undefined): string {
    return routingTarget === undefined ? workspaceId : routingTarget ?? '';
}

/**
 * Cache of resolved file diffs, keyed by clone + source.cacheKey + file + flags.
 * Makes full-context toggles and revisits instant with zero network; a source's
 * cacheKey carries its revision (commit hash, PR head SHA), so a new revision
 * yields new keys naturally. Bounded, insertion-order LRU.
 */
const DIFF_FETCH_CACHE_MAX = 100;
const diffFetchCache = new Map<string, DiffFetchResult>();

function diffFetchCacheKey(workspaceId: string, sourceKey: string, filePath: string, options?: DiffFetchOptions): string {
    return JSON.stringify([workspaceId, lookupCloneBaseUrl(workspaceId) ?? null, sourceKey, filePath, !!options?.full, !!options?.fullContext]);
}

/** A cached file diff for this clone + source + file + flags, or undefined on a miss. */
export function peekDiffCache(workspaceId: string, sourceKey: string, filePath: string, options?: DiffFetchOptions): DiffFetchResult | undefined {
    return diffFetchCache.get(diffFetchCacheKey(workspaceId, sourceKey, filePath, options));
}

/** Seed the cache, e.g. with per-file sections split out of a whole-commit diff. */
export function primeDiffCache(workspaceId: string, sourceKey: string, filePath: string, result: DiffFetchResult, options?: DiffFetchOptions): void {
    const key = diffFetchCacheKey(workspaceId, sourceKey, filePath, options);
    if (diffFetchCache.has(key)) return;
    diffFetchCache.set(key, result);
    if (diffFetchCache.size > DIFF_FETCH_CACHE_MAX) {
        const oldest = diffFetchCache.keys().next().value;
        if (oldest !== undefined) diffFetchCache.delete(oldest);
    }
}

/** Clear the client-side diff fetch cache. Exported for testing. */
export function clearDiffFetchCache(): void {
    diffFetchCache.clear();
}

/**
 * Load one file's diff from a source, answering from the cache when it can.
 * `workspaceId` is the clone the source routes to (see FileDiffPanel).
 */
export async function loadSourceFileDiff(
    source: Pick<DiffSource, 'cacheKey' | 'fetchFileDiff'>,
    workspaceId: string,
    filePath: string,
    options?: DiffFetchOptions,
): Promise<DiffFetchResult> {
    options?.signal?.throwIfAborted();
    const flags = { full: options?.full, fullContext: options?.fullContext };
    const cached = peekDiffCache(workspaceId, source.cacheKey, filePath, flags);
    if (cached) return cached;
    const result = await source.fetchFileDiff(filePath, options);
    options?.signal?.throwIfAborted();
    primeDiffCache(workspaceId, source.cacheKey, filePath, result, flags);
    return result;
}

/**
 * Fetch a diff route (routed to the workspace's clone) and normalize the
 * `{ diff, truncated?, totalLines?, fullContextUnavailable? }` answer.
 * `workspaceId` selects the clone: a remote clone's diff lands on its own
 * server; a local/unknown id resolves to the default origin.
 */
export async function fetchDiffUrl(workspaceId: string, url: string, signal?: AbortSignal): Promise<DiffFetchResult> {
    signal?.throwIfAborted();
    if (workspaceId && resolveCloneRoute(workspaceId).kind === 'unresolved-remote') throw new Error('Git review owner is unavailable');
    const data = await requestForWorkspace<{
        diff?: string;
        truncated?: boolean;
        totalLines?: number;
        fullContextUnavailable?: boolean;
    }>(workspaceId, url, signal ? { signal } : undefined);
    signal?.throwIfAborted();
    return {
        diff: data.diff ?? '',
        truncated: !!data.truncated,
        totalLines: data.totalLines ?? 0,
        fullContextUnavailable: data.fullContextUnavailable === true ? true : undefined,
    };
}

/**
 * Create a DiffSource backed by a pull request's diff endpoint.
 *
 * Reads PullRequestService on the clone's server; the cache key is origin
 * scoped so same-origin clones share cache identity.
 */
export function createPrDiffSource(
    workspaceId: string,
    repoId: string,
    prId: string,
    options: {
        originId: string;
        headSha?: string;
        baseSha?: string;
        routingTarget?: string | null;
        files?: string[];
        title?: string;
    },
): DiffSource {
    const prOptions = { workspaceId, repoId };
    // Resolve the client per call, like the other factories above: the clone
    // registry fills in asynchronously, so resolving once at construction can
    // permanently capture the local page-origin client for a remote clone.
    const client = () => getGitReviewClient(workspaceId, options.routingTarget);

    return {
        routingTarget: options.routingTarget,
        ...(options.baseSha && options.headSha ? { fileContextRefs: { baseRef: options.baseSha, headRef: options.headSha } } : {}),
        label: options?.title ? `PR: ${options.title}` : `PR #${prId}`,

        async fetchFileDiff(filePath: string, fetchOptions?: DiffFetchOptions): Promise<DiffFetchResult> {
            const result = await prReads(client()).getFileDiffForOrigin(options.originId, prId, filePath, {
                ...prOptions, fullContext: fetchOptions?.fullContext, signal: fetchOptions?.signal,
            });
            return { ...result, truncated: false, totalLines: 0 };
        },

        fetchFileContent(filePath: string): Promise<GitFileDiffContentResponse> {
            return prReads(client()).getFileDiffContentForOrigin(options.originId, prId, filePath, prOptions);
        },

        supportsFullContext: true,

        fetchFullDiff(signal?: AbortSignal): Promise<string> {
            return prReads(client()).getDiffForOrigin(options.originId, prId, { ...prOptions, signal });
        },

        commentContext(filePath: string): DiffCommentContext {
            return {
                repositoryId: workspaceId,
                filePath,
                oldRef: `pr-${prId}-base`,
                newRef: `pr-${prId}-head`,
            };
        },

        files: options?.files ?? [],

        chat: null, // PR chat lives at the pop-out level, not per-file (uses workspaceId + prId + currentFilePath)

        supportsTruncation: false,

        cacheKey: `pr:${options.originId}:${prId}${options.headSha ? `:${options.headSha}` : ''}${options.baseSha ? `:base:${options.baseSha}` : ''}`,

        async fetchFileList(): Promise<string[]> {
            return extractFilePathsFromDiff(await prReads(client()).getDiffForOrigin(options.originId, prId, prOptions));
        },
    };
}

/**
 * Extract file paths from a combined unified diff text.
 * Used by createPrDiffSource to lazily populate the file list.
 */
export function extractFilePathsFromDiff(diffText: string): string[] {
    const paths: string[] = [];
    for (const line of diffText.split('\n')) {
        if (line.startsWith('diff --git ')) {
            const body = line.slice('diff --git '.length);
            // Extract b/path from "a/old b/new"
            const bIdx = body.lastIndexOf(' b/');
            if (bIdx !== -1) {
                paths.push(body.slice(bIdx + 3));
            }
        }
    }
    return paths;
}

/**
 * Extract file paths with per-file line stats (additions/deletions)
 * from a combined unified diff text.
 */
export interface DiffFileStat {
    path: string;
    additions: number;
    deletions: number;
}

export function extractFileStatsFromDiff(diffText: string): DiffFileStat[] {
    const results: DiffFileStat[] = [];
    let current: DiffFileStat | null = null;

    for (const line of diffText.split('\n')) {
        if (line.startsWith('diff --git ')) {
            if (current) results.push(current);
            const body = line.slice('diff --git '.length);
            const bIdx = body.lastIndexOf(' b/');
            const path = bIdx !== -1 ? body.slice(bIdx + 3) : '';
            current = { path, additions: 0, deletions: 0 };
        } else if (current) {
            if (line.startsWith('+') && !line.startsWith('+++')) {
                current.additions++;
            } else if (line.startsWith('-') && !line.startsWith('---')) {
                current.deletions++;
            }
        }
    }
    if (current) results.push(current);

    return results;
}

/**
 * Extract the diff text for a single file from a combined unified diff.
 * Returns the raw diff section (from `diff --git` to the next `diff --git` or EOF).
 */
export function extractFileDiffFromCombined(combinedDiff: string, filePath: string): string | null {
    const lines = combinedDiff.split('\n');
    let capturing = false;
    let result: string[] = [];

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.startsWith('diff --git ')) {
            if (capturing) break; // hit next file
            // Check if this is the file we want
            const body = line.slice('diff --git '.length);
            const bIdx = body.lastIndexOf(' b/');
            const path = bIdx !== -1 ? body.slice(bIdx + 3) : '';
            if (path === filePath) {
                capturing = true;
                result.push(line);
            }
        } else if (capturing) {
            result.push(line);
        }
    }

    return result.length > 0 ? result.join('\n') : null;
}
