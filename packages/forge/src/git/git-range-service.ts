/**
 * Branch-range ref resolution and public metadata conversion.
 * Rust owns the ref reads (host or WSL), patch planning, execution and
 * processing; this class keeps the default-branch cache, logging and the
 * public shapes.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
    countCommitsAhead, loadNativeForgeGitRepo, loadNativeGit, readCurrentBranch, readDefaultBranch,
    readFileAtRef, readMergeBase, readUpstreamBranch, resolveRangeBaseRef,
} from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { loadRangePatch } from '../diff/local-patch';
import { GitCommitRange, GitCommitRangeFile, GitRangeBaseMode, GitRangeConfig } from './types';

/**
 * Options for {@link GitRangeService.detectCommitRange}.
 */
export interface DetectCommitRangeOptions {
    /** Which ref to diff against. Defaults to `'default-branch'`. */
    baseMode?: GitRangeBaseMode;
    signal?: AbortSignal;
}

/**
 * Internal resolved config with all defaults applied.
 */
interface ResolvedGitRangeConfig {
    maxFiles: number;
    showOnDefaultBranch: boolean;
}

const DEFAULT_CONFIG: ResolvedGitRangeConfig = {
    maxFiles: 100,
    showOnDefaultBranch: false,
};

export class GitRangeService {
    private config: ResolvedGitRangeConfig;

    /** Cache for default branch detection */
    private defaultBranchCache: Map<string, { branch: string; timestamp: number }> = new Map();
    private static readonly DEFAULT_BRANCH_CACHE_TTL = 60000; // 1 minute

    constructor(config?: GitRangeConfig) {
        this.config = {
            maxFiles: config?.maxFiles ?? DEFAULT_CONFIG.maxFiles,
            showOnDefaultBranch: config?.showOnDefaultBranch ?? DEFAULT_CONFIG.showOnDefaultBranch,
        };
    }

    /**
     * Load the capabilities before a try/catch: a missing or stale binary is a
     * `NativeAddonLoadError` naming the rebuild, and catching it as "no
     * default branch" would hide it behind an empty range view.
     */
    private native(): void {
        loadNativeGit();
        loadNativeForgeGitRepo();
    }

    /**
     * Get the current branch name.
     *
     * `'HEAD'` stands in for a detached HEAD and for a repository with no
     * commits yet — the two cases `rev-parse --abbrev-ref HEAD` answered with
     * that literal string or with a non-zero exit.
     *
     * @returns Current branch name or 'HEAD' if detached
     */
    async getCurrentBranch(repoRoot: string): Promise<string> {
        this.native();
        try {
            return (await readCurrentBranch(repoRoot)) || 'HEAD';
        } catch (error) {
            getLogger().error(LogCategory.GIT, 'Failed to get current branch', error instanceof Error ? error : undefined);
            return 'HEAD';
        }
    }

    /**
     * Detect the default remote branch (origin/main or origin/master).
     * @returns Default remote branch name or null if not found
     */
    async getDefaultRemoteBranch(repoRoot: string): Promise<string | null> {
        if (!fs.existsSync(repoRoot)) {
            return null;
        }
        // Check cache first
        const cached = this.defaultBranchCache.get(repoRoot);
        if (cached && Date.now() - cached.timestamp < GitRangeService.DEFAULT_BRANCH_CACHE_TTL) {
            return cached.branch;
        }

        this.native();
        try {
            const found = await readDefaultBranch(repoRoot);
            if (!found) {
                return null;
            }
            // Only the remote-derived answers are memoised, which is the split
            // this cache has always had — a local `main` fallback means the
            // remote refs are not there yet, and caching it would keep the
            // range view pointing at the wrong base for a minute after a fetch.
            if (found.fromRemote) {
                this.defaultBranchCache.set(repoRoot, { branch: found.name, timestamp: Date.now() });
            }
            return found.name;
        } catch (error) {
            getLogger().error(LogCategory.GIT, 'Failed to detect default branch', error instanceof Error ? error : undefined);
            return null;
        }
    }

    /**
     * Resolve the current branch's upstream (tracking) ref, e.g. `origin/my-feature`.
     *
     * Deliberately uncached: the upstream changes whenever the branch changes, and
     * this is a single cheap ref read.
     *
     * @returns The upstream ref, or null when the branch has no upstream.
     */
    async getUpstreamBranch(repoRoot: string): Promise<string | null> {
        if (!fs.existsSync(repoRoot)) {
            return null;
        }
        this.native();
        try {
            return await readUpstreamBranch(repoRoot);
        } catch {
            // No upstream configured for this branch (or detached HEAD).
            return null;
        }
    }

    /**
     * Get the merge base between two refs.
     */
    async getMergeBase(repoRoot: string, ref1: string, ref2: string): Promise<string | null> {
        this.native();
        try {
            return await readMergeBase(repoRoot, ref1, ref2);
        } catch (error) {
            getLogger().error(LogCategory.GIT, `Failed to get merge base for ${ref1}..${ref2}`, error instanceof Error ? error : undefined);
            return null;
        }
    }

    /**
     * Count commits ahead of the base ref.
     */
    async countCommitsAhead(repoRoot: string, baseRef: string, headRef: string): Promise<number> {
        this.native();
        try {
            return await countCommitsAhead(repoRoot, baseRef, headRef);
        } catch (error) {
            getLogger().error(LogCategory.GIT, `Failed to count commits ahead for ${baseRef}..${headRef}`, error instanceof Error ? error : undefined);
            return 0;
        }
    }

    /** Get files changed in a commit range through the shared patch backend. */
    async getChangedFiles(repoRoot: string, baseRef: string, headRef: string, signal?: AbortSignal): Promise<GitCommitRangeFile[]> {
        return (await this.getRangeMetadata(repoRoot, baseRef, headRef, signal)).files;
    }

    /** Get complete patch statistics, including files beyond the display cap. */
    async getDiffStats(repoRoot: string, baseRef: string, headRef: string, signal?: AbortSignal): Promise<{ additions: number; deletions: number }> {
        const { additions, deletions } = await this.getRangeMetadata(repoRoot, baseRef, headRef, signal);
        return { additions, deletions };
    }

    private async getRangeMetadata(repoRoot: string, baseRef: string, headRef: string, signal?: AbortSignal) {
        signal?.throwIfAborted();
        loadNativeGit();
        try {
            const { files, summary } = await loadRangePatch(repoRoot, baseRef, headRef, undefined, { signal });
            return {
                files: files.map(file => ({
                    path: file.path,
                    status: file.status,
                    additions: file.additions ?? 0,
                    deletions: file.deletions ?? 0,
                    oldPath: file.originalPath,
                    repositoryRoot: repoRoot,
                })),
                additions: summary.additions,
                deletions: summary.deletions,
            };
        } catch (error) {
            signal?.throwIfAborted();
            getLogger().error(LogCategory.GIT, `Failed to get range metadata for ${baseRef}...${headRef}`, error instanceof Error ? error : undefined);
            return { files: [], additions: 0, deletions: 0 };
        }
    }

    /**
     * Resolve the base ref for a requested base mode.
     *
     * `upstream` silently degrades to the default branch when the current branch
     * has no upstream — the caller learns about it from `baseModeFallback`.
     */
    async resolveBaseRef(
        repoRoot: string,
        baseMode: GitRangeBaseMode = 'default-branch'
    ): Promise<{ baseRef: string | null; baseMode: GitRangeBaseMode; baseModeFallback?: true }> {
        this.native();
        try {
            const resolved = await resolveRangeBaseRef(repoRoot, baseMode);
            return {
                baseRef: resolved.baseRef ?? null,
                baseMode: resolved.baseMode as GitRangeBaseMode,
                ...(resolved.baseModeFallback && { baseModeFallback: true as const }),
            };
        } catch (error) {
            getLogger().error(LogCategory.GIT, 'Failed to resolve base ref', error instanceof Error ? error : undefined);
            // Nothing resolved, but the mode still has to be reported the
            // way it would have been: an `upstream` request that produced
            // no upstream is a fallback, whether it failed or was absent.
            return baseMode === 'upstream'
                ? { baseRef: null, baseMode: 'default-branch', baseModeFallback: true }
                : { baseRef: null, baseMode: 'default-branch' };
        }
    }

    /**
     * Detect and return the commit range for the current branch.
     *
     * @param options.baseMode `'default-branch'` (default) diffs against the repo's
     *   default remote branch; `'upstream'` diffs against `@{upstream}` so only
     *   unpushed commits show. In `upstream` mode an empty range is still returned
     *   (there is nothing unpushed) so callers can keep the range view open.
     * @returns GitCommitRange or null if no range detected
     */
    async detectCommitRange(repoRoot: string, options?: DetectCommitRangeOptions): Promise<GitCommitRange | null> {
        const signal = options?.signal;
        signal?.throwIfAborted();
        if (!fs.existsSync(repoRoot)) {
            return null;
        }
        // Load before the try. Everything below turns a git failure into a null
        // range, which is the right answer for a repository with no base branch
        // and the wrong one for a missing addon — that has to arrive with its
        // rebuild instruction rather than as "no range here".
        this.native();
        try {
            const currentBranch = await this.getCurrentBranch(repoRoot);
            signal?.throwIfAborted();

            const resolved = await this.resolveBaseRef(repoRoot, options?.baseMode);
            signal?.throwIfAborted();
            const baseRef = resolved.baseRef;
            if (!baseRef) {
                return null;
            }

            const mergeBase = await this.getMergeBase(repoRoot, 'HEAD', baseRef);
            signal?.throwIfAborted();
            if (!mergeBase) {
                return null;
            }

            const commitCount = await this.countCommitsAhead(repoRoot, baseRef, 'HEAD');
            signal?.throwIfAborted();

            // If no commits ahead, don't show the range — except in upstream mode,
            // where "nothing unpushed" is a valid, informative result and hiding
            // the range would also hide the base-mode toggle.
            if (commitCount === 0 && resolved.baseMode !== 'upstream') {
                return null;
            }

            const { files, additions, deletions } = await this.getRangeMetadata(repoRoot, baseRef, 'HEAD', signal);

            return {
                baseRef,
                headRef: 'HEAD',
                commitCount,
                files: files.length > this.config.maxFiles ? files.slice(0, this.config.maxFiles) : files,
                additions,
                deletions,
                mergeBase,
                branchName: currentBranch !== 'HEAD' ? currentBranch : undefined,
                repositoryRoot: repoRoot,
                repositoryName: path.basename(repoRoot),
                baseMode: resolved.baseMode,
                ...(resolved.baseModeFallback && { baseModeFallback: true as const })
            };
        } catch (error) {
            signal?.throwIfAborted();
            getLogger().error(LogCategory.GIT, 'Failed to detect commit range', error instanceof Error ? error : undefined);
            return null;
        }
    }

    /**
     * Get the diff content for a specific file in a commit range.
     */
    async getFileDiff(repoRoot: string, baseRef: string, headRef: string, filePath: string, signal?: AbortSignal): Promise<string> {
        signal?.throwIfAborted();
        loadNativeGit();
        try {
            const gitPath = filePath.replace(/\\/g, '/');
            return (await loadRangePatch(repoRoot, baseRef, headRef, gitPath, { contextLines: 99999, signal })).content.raw;
        } catch (error) {
            signal?.throwIfAborted();
            getLogger().error(LogCategory.GIT, `Failed to get file diff for ${filePath}`, error instanceof Error ? error : undefined);
            return '';
        }
    }

    /**
     * Get file content at a specific ref.
     *
     * On the native path the blob is read out of the object database, so the
     * content keeps the trailing newline `git show` loses on the way across —
     * the review pane splits on `\n`, so the only visible difference is that a
     * file which genuinely ends without one is no longer spelled the same as
     * one that does. A ref or path that names nothing answers with the empty
     * string, which is what the non-zero exit already meant here.
     */
    async getFileAtRef(repoRoot: string, ref: string, filePath: string): Promise<string> {
        this.native();
        try {
            const gitPath = filePath.replace(/\\/g, '/');
            return (await readFileAtRef(repoRoot, ref, gitPath)) ?? '';
        } catch {
            return '';
        }
    }

    /**
     * Get the full diff for a commit range.
     */
    async getRangeDiff(repoRoot: string, baseRef: string, headRef: string, signal?: AbortSignal): Promise<string> {
        signal?.throwIfAborted();
        loadNativeGit();
        try {
            return (await loadRangePatch(repoRoot, baseRef, headRef, undefined, { signal })).content.raw;
        } catch (error) {
            signal?.throwIfAborted();
            getLogger().error(LogCategory.GIT, `Failed to get range diff for ${baseRef}...${headRef}`, error instanceof Error ? error : undefined);
            return '';
        }
    }

    /**
     * Invalidate the default branch cache.
     * @param repoRoot If provided, clears only that repo; otherwise clears all.
     */
    invalidateCache(repoRoot?: string): void {
        if (repoRoot) {
            this.defaultBranchCache.delete(repoRoot);
        } else {
            this.defaultBranchCache.clear();
        }
    }

    /**
     * Dispose of resources.
     */
    dispose(): void {
        this.defaultBranchCache.clear();
    }
}
