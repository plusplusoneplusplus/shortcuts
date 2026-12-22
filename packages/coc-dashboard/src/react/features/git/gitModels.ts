/**
 * GitService answers as the git UI's row models: commit rows (`GitCommitItem`), changed-file rows with one-letter
 * statuses, working-tree rows with absolute paths, and a file's two full-text sides.
 */

import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import { ChangeStage, CompareBase, FileStatus, type Commit, type DiffResponse, type FileChange as GitFileChange, type GetStatusResponse, type Worktree } from '@plusplusoneplusplus/coc-api';
import type { CleanupWorktreeResponse, GitFileDiffContentResponse, GitRangeBaseMode, GitWorkingTreeChangesResponse, WorktreeMetadata } from '@plusplusoneplusplus/coc-shared/coc';
import type { CocClient } from '../../api/coc-client';
import type { GitCommitItem } from './commits/commitListTypes';
import { changeStageOf, gitService } from './gitService';
import type { FileChange } from './diff/FileTree';
import type { WorkingTreeChange } from './working-tree/WorkingTree';
import { tr } from '../../../i18n';

/** A timestamp as an ISO string; empty when unset. */
export const isoOf = (t: Timestamp | undefined): string => (t ? timestampDate(t).toISOString() : '');

export function commitItemOf(c: Commit): GitCommitItem {
    return {
        hash: c.sha, shortHash: c.shortSha, subject: c.subject, author: c.author,
        ...(c.authorEmail ? { authorEmail: c.authorEmail } : {}),
        date: isoOf(c.committedAt), parentHashes: c.parentShas,
        ...(c.body ? { body: c.body } : {}),
    };
}

const STATUS_CHAR: Record<FileStatus, string> = {
    [FileStatus.UNSPECIFIED]: '',
    [FileStatus.MODIFIED]: 'M',
    [FileStatus.ADDED]: 'A',
    [FileStatus.DELETED]: 'D',
    [FileStatus.RENAMED]: 'R',
    [FileStatus.COPIED]: 'C',
    [FileStatus.UNTRACKED]: '?',
    [FileStatus.CONFLICTED]: 'U',
};

/** A file status as the one-letter code the file rows show (M, A, D, R, C, ?, U). */
export const statusCharOf = (status: FileStatus): string => STATUS_CHAR[status] ?? '';

export function fileChangeOf(f: GitFileChange): FileChange {
    return {
        status: statusCharOf(f.status), path: f.path, additions: f.additions, deletions: f.deletions,
        ...(f.oldPath ? { oldPath: f.oldPath } : {}),
    };
}

export const compareBaseOf = (mode: GitRangeBaseMode | undefined): CompareBase =>
    (mode === 'upstream' ? CompareBase.UPSTREAM : CompareBase.DEFAULT_BRANCH);
export const baseModeOf = (base: CompareBase): GitRangeBaseMode =>
    (base === CompareBase.UPSTREAM ? 'upstream' : 'default-branch');

const STAGE_NAME: Partial<Record<ChangeStage, WorkingTreeChange['stage']>> = {
    [ChangeStage.STAGED]: 'staged', [ChangeStage.UNSTAGED]: 'unstaged', [ChangeStage.UNTRACKED]: 'untracked',
};

const basename = (p: string) => p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1);

/** `rel` under `root`, with the root's own separator. */
export function joinRoot(root: string, rel: string): string {
    if (!root) {return rel;}
    const windows = root.includes('\\') && !root.includes('/');
    const sep = windows ? '\\' : '/';
    return `${root.replace(/[\\/]+$/, '')}${sep}${windows ? rel.replace(/\//g, '\\') : rel}`;
}

/** A GetStatus answer's changes as working-tree rows (absolute paths under the checkout). */
export function workingTreeChangesOf(r: Pick<GetStatusResponse, 'changes' | 'rootPath'>): WorkingTreeChange[] {
    const repositoryName = basename(r.rootPath.replace(/[\\/]+$/, ''));
    return r.changes.map(c => ({
        filePath: joinRoot(r.rootPath, c.path),
        ...(c.oldPath ? { originalPath: joinRoot(r.rootPath, c.oldPath), oldPath: joinRoot(r.rootPath, c.oldPath) } : {}),
        status: statusCharOf(c.status),
        stage: STAGE_NAME[c.stage] ?? ('' as WorkingTreeChange['stage']),
        repositoryRoot: r.rootPath,
        repositoryName,
        ...(c.additions || c.deletions || !c.binary ? { additions: c.additions, deletions: c.deletions } : {}),
        ...(c.binary ? { isBinary: true } : {}),
    }));
}

/** A Diff{sides} answer as the file's two full texts. */
export function diffSidesOf(r: DiffResponse, path: string): GitFileDiffContentResponse {
    return {
        path, fileName: basename(path), language: r.language,
        base: { content: r.base?.content ?? '', ref: r.base?.ref ?? '', exists: r.base?.exists ?? false },
        head: { content: r.head?.content ?? '', ref: r.head?.ref ?? '', exists: r.head?.exists ?? false },
        binary: r.binary, tooLarge: r.tooLarge,
        modifiedMatchesWorkingCopy: r.headMatchesWorkingCopy,
    };
}

/** A Diff answer's patch with its truncation. */
export function diffPatchOf(r: DiffResponse): { diff: string; truncated: boolean; totalLines: number } {
    return { diff: r.diff, truncated: r.truncated, totalLines: r.truncated ? r.totalLines : 0 };
}

/** One commit (no files) as a commit row; rejects when the commit is unknown. */
export async function readCommitItem(client: Pick<CocClient, 'options'>, repoId: string, sha: string): Promise<GitCommitItem> {
    const r = await gitService(client).getCommit({ repoId, sha, skipFiles: true });
    if (!r.commit) {throw new Error(tr('git.commitShaNotFound', { sha }));}
    return commitItemOf(r.commit);
}

/** A commit's changed files as file rows. */
export async function readCommitFiles(client: Pick<CocClient, 'options'>, repoId: string, sha: string): Promise<FileChange[]> {
    const r = await gitService(client).getCommit({ repoId, sha });
    return r.files.map(fileChangeOf);
}

export function worktreeOf(repoId: string, w: Worktree): WorktreeMetadata {
    return {
        id: w.id, workspaceId: repoId, path: w.path, branch: w.branch,
        ...(w.baseRef ? { baseRef: w.baseRef } : {}),
        baseSha: w.baseSha, createdAt: isoOf(w.createdAt), sourceDirty: w.sourceDirty,
        ...(w.sourceDirtyWarning ? { sourceDirtyWarning: w.sourceDirtyWarning } : {}),
        ...(w.chatId ? { processId: w.chatId } : {}),
        ...(w.ralphSessionId ? { ralphSessionId: w.ralphSessionId } : {}),
        status: w.status as WorktreeMetadata['status'],
        ...(w.cleanedAt ? { cleanedAt: isoOf(w.cleanedAt) } : {}),
    };
}

/** Remove a CoC-created worktree's checkout (the branch stays); rejects when git or a running task refuses. */
export async function cleanupWorktree(client: Pick<CocClient, 'options'>, repoId: string, worktreeId: string): Promise<CleanupWorktreeResponse> {
    const r = await gitService(client).run({ repoId, op: { case: 'removeWorktree', value: worktreeId } });
    if (!r.success || !r.worktree) {throw new Error(r.message || tr('git.failedToCleanUpWorktree'));}
    return { worktree: worktreeOf(repoId, r.worktree), alreadyCleaned: r.alreadyRemoved };
}

export type WorkingTreeRead = Omit<GitWorkingTreeChangesResponse, 'changes'> & { changes: WorkingTreeChange[] };

/** The working tree's changes (absolute paths), stopped operation and untracked cap. */
export async function readWorkingTree(client: Pick<CocClient, 'options'>, repoId: string, options: { refresh?: boolean } = {}): Promise<WorkingTreeRead> {
    const r = await gitService(client).getStatus({ repoId, skipBranch: true, refresh: options.refresh ?? false });
    return {
        changes: workingTreeChangesOf(r),
        repoState: { operation: (r.operation || 'none') as GitWorkingTreeChangesResponse['repoState']['operation'], conflictFiles: r.conflictPaths },
        ...(r.untrackedTruncated ? { untrackedTotal: r.untrackedTotal, untrackedTruncated: true } : {}),
    };
}

/** One working-tree file's two full texts for its stage (HEAD/index/disk). */
export async function readWorkingTreeFileSides(client: Pick<CocClient, 'options'>, repoId: string, path: string, stage: string): Promise<GitFileDiffContentResponse> {
    return diffSidesOf(await gitService(client).diff({ repoId, path, sides: true, source: { case: 'stage', value: changeStageOf(stage) } }), path);
}
