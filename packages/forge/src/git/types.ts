/**
 * Editor URI objects are represented as `filePath: string`.
 * UI-only types (`GitSectionType`, `GitViewCounts`) are omitted.
 */

import type { NativeGitCommitFile } from '@plusplusoneplusplus/coc-native';

/**
 * Git change status types matching git's porcelain output.
 */
export type GitChangeStatus = NativeGitCommitFile['status'];

export type GitChangeStage = 'staged' | 'unstaged' | 'untracked';

export interface GitChange {
    /** Absolute path to the changed file */
    filePath: string;
    /** Original path (for renames/copies) */
    originalPath?: string;
    /** Type of change */
    status: GitChangeStatus;
    /** Whether staged, unstaged, or untracked */
    stage: GitChangeStage;
    /** Repository root path this change belongs to */
    repositoryRoot: string;
    /** Repository display name (folder name or basePath alias) */
    repositoryName: string;
    /** Counts for this section only; absent when unavailable or binary. */
    additions?: number;
    deletions?: number;
    isBinary?: boolean;
}

export interface GitChangeCounts {
    staged: number;
    unstaged: number;
    untracked: number;
    total: number;
}

export interface GitCommit {
    /** Full commit hash */
    hash: string;
    /** Abbreviated commit hash (typically 7 characters) */
    shortHash: string;
    /** Commit subject (first line of message) */
    subject: string;
    /** Commit message after the subject (`%b`), trimmed; `''` when there is none */
    body: string;
    /** Author name */
    authorName: string;
    /** Author email */
    authorEmail: string;
    /** ISO 8601 formatted date */
    date: string;
    /** Human-readable relative date (e.g., "2 hours ago") */
    relativeDate: string;
    /** Parent commit hashes (space-separated for merges) */
    parentHashes: string;
    /** Refs pointing to this commit (branches, tags) */
    refs: string[];
    /** Repository root path this commit belongs to */
    repositoryRoot: string;
    /** Repository display name */
    repositoryName: string;
    /** Whether this commit is ahead of the remote tracking branch (unpushed) */
    isAheadOfRemote?: boolean;
}

export interface CommitLoadOptions {
    /** Maximum number of commits to load */
    maxCount: number;
    /** Number of commits to skip (for pagination) */
    skip: number;
    /** Optional search string to filter commits by message (uses --grep, case-insensitive) */
    search?: string;
}

export interface CommitLoadResult {
    /** Loaded commits */
    commits: GitCommit[];
    /** Whether there are more commits available */
    hasMore: boolean;
}

export interface GitCommitFile {
    /** Relative path to the file within the repository */
    path: string;
    /** Original path for renames/copies */
    originalPath?: string;
    /** Type of change */
    status: GitChangeStatus;
    /** Commit hash this file change belongs to */
    commitHash: string;
    /** Parent commit hash for diff comparison */
    parentHash: string;
    /** Repository root path */
    repositoryRoot: string;
    /** Number of lines added (from --numstat) */
    additions?: number;
    /** Number of lines deleted (from --numstat) */
    deletions?: number;
}

export interface GitCommentCounts {
    open: number;
    resolved: number;
    total: number;
}

/**
 * Represents a range of commits (e.g., feature branch changes vs origin/main).
 */
/**
 * Which ref the branch diff is compared against.
 *
 * - `default-branch`: the repo's default remote branch (origin/main, …) — everything on this branch.
 * - `upstream`: the current branch's `@{upstream}` — unpushed commits only.
 */
export type GitRangeBaseMode = 'default-branch' | 'upstream';

export interface GitCommitRange {
    /** Base reference (usually origin/main or origin/master) */
    baseRef: string;
    /** Head reference (usually HEAD or branch name) */
    headRef: string;
    /** Number of commits in range */
    commitCount: number;
    /** Files changed in range */
    files: GitCommitRangeFile[];
    /** Total line additions */
    additions: number;
    /** Total line deletions */
    deletions: number;
    /** Merge base commit hash */
    mergeBase: string;
    /** Current branch name (if any) */
    branchName?: string;
    /** Repository root path */
    repositoryRoot: string;
    /** Repository display name */
    repositoryName: string;
    /** Base mode actually used to resolve `baseRef` */
    baseMode: GitRangeBaseMode;
    /** Set when `upstream` was requested but the branch has no upstream, so the default branch was used instead */
    baseModeFallback?: true;
}

export interface GitCommitRangeFile {
    /** File path relative to repository root */
    path: string;
    /** Change status */
    status: GitChangeStatus;
    /** Line additions for this file */
    additions: number;
    /** Line deletions for this file */
    deletions: number;
    /** Old path (for renames) */
    oldPath?: string;
    /** Repository root path */
    repositoryRoot: string;
}

export interface GitRangeConfig {
    /** Maximum number of changed files to return from detectCommitRange (default: 100) */
    maxFiles?: number;
    /** Whether to return a range when current branch has 0 commits ahead (default: false) */
    showOnDefaultBranch?: boolean;
}
