/**
 * The REST git client's reads (`client.git.listCommits`, `getWorkingTreeChanges`,
 * `getBranchRange`, ... in coc-client) over GitService, keeping the REST
 * answers: one-letter file statuses, ISO dates, `hash`/`shortHash` names,
 * absolute working-tree paths with their repository root, `onDefaultBranch`
 * for a branch with nothing to compare. Lets the dashboard move onto the RPC
 * without changing its git shapes. Browser-safe.
 */
import type { Client } from '@connectrpc/connect';
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import {
    ChangeStage, CompareBase, FileStatus,
    type Commit, type DiffResponse, type FileChange, type GitService, type Operation,
} from './gen/coc/v1/git_pb';

export type GitRangeBase = 'default-branch' | 'upstream';
export type GitChangeStage = 'staged' | 'unstaged' | 'untracked';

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
const STAGE_NAME: Partial<Record<ChangeStage, GitChangeStage>> = {
    [ChangeStage.STAGED]: 'staged', [ChangeStage.UNSTAGED]: 'unstaged', [ChangeStage.UNTRACKED]: 'untracked',
};
const STAGES: Record<GitChangeStage, ChangeStage> = {
    staged: ChangeStage.STAGED, unstaged: ChangeStage.UNSTAGED, untracked: ChangeStage.UNTRACKED,
};

const iso = (t: Timestamp | undefined) => (t ? timestampDate(t).toISOString() : '');
const base = (b: GitRangeBase | undefined) => (b === 'upstream' ? CompareBase.UPSTREAM : CompareBase.DEFAULT_BRANCH);
const baseName = (b: CompareBase): GitRangeBase => (b === CompareBase.UPSTREAM ? 'upstream' : 'default-branch');
const basename = (p: string) => p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1);

/** `rel` under `root`, with the root's own separator. */
export function joinRoot(root: string, rel: string): string {
    if (!root) {return rel;}
    const windows = root.includes('\\') && !root.includes('/');
    const sep = windows ? '\\' : '/';
    return `${root.replace(/[\\/]+$/, '')}${sep}${windows ? rel.replace(/\//g, '\\') : rel}`;
}

export function commitJson(c: Commit) {
    return {
        hash: c.sha, shortHash: c.shortSha, subject: c.subject, author: c.author,
        ...(c.authorEmail ? { authorEmail: c.authorEmail } : {}),
        date: iso(c.committedAt), parentHashes: c.parentShas,
        ...(c.body ? { body: c.body } : {}),
    };
}

export function fileJson(f: FileChange) {
    return {
        status: STATUS_CHAR[f.status] ?? '', path: f.path, additions: f.additions, deletions: f.deletions,
        ...(f.oldPath ? { oldPath: f.oldPath } : {}),
    };
}

const patch = (r: DiffResponse, path?: string) => ({
    diff: r.diff,
    ...(r.truncated ? { truncated: true, totalLines: r.totalLines } : {}),
    ...(path !== undefined ? { path } : {}),
});

const sides = (r: DiffResponse, path: string) => ({
    path, fileName: basename(path), language: r.language,
    base: { content: r.base?.content ?? '', ref: r.base?.ref ?? '', exists: r.base?.exists ?? false },
    head: { content: r.head?.content ?? '', ref: r.head?.ref ?? '', exists: r.head?.exists ?? false },
    binary: r.binary, tooLarge: r.tooLarge,
    ...(r.headMatchesWorkingCopy ? { modifiedMatchesWorkingCopy: true } : {}),
});

export function operationJson(repoId: string, op: Operation) {
    return {
        id: op.id, workspaceId: repoId, op: op.kind, status: op.status, startedAt: iso(op.startedAt),
        ...(op.finishedAt ? { finishedAt: iso(op.finishedAt) } : {}),
        ...(op.output ? { output: op.output } : {}),
        ...(op.error ? { error: op.error } : {}),
        ...(op.metadata ? { metadata: op.metadata as Record<string, unknown> } : {}),
    };
}

export function createGitFacade(rpc: Client<typeof GitService>) {
    const status = async (repoId: string, opts: { refresh?: boolean; skipBranch?: boolean; skipChanges?: boolean }) =>
        rpc.getStatus({ repoId, refresh: opts.refresh ?? false, skipBranch: opts.skipBranch ?? false, skipChanges: opts.skipChanges ?? false });
    const repoState = (r: { operation: string; conflictPaths: string[] }) => ({ operation: r.operation || 'none', conflictFiles: r.conflictPaths });

    return {
        async listCommits(repoId: string, q: { limit?: number; skip?: number; refresh?: boolean; search?: string } = {}) {
            const r = await rpc.listCommits({
                repoId, pageSize: q.limit ?? 50, pageToken: q.skip ? String(q.skip) : '', query: q.search ?? '', refresh: q.refresh ?? false,
            });
            return { commits: r.commits.map(commitJson), unpushedCount: r.unpushedCount, ...(r.upstream ? { upstream: r.upstream } : {}) };
        },

        async listFileHistory(repoId: string, path: string, q: { limit?: number; skip?: number } = {}) {
            const r = await rpc.listCommits({ repoId, path, pageSize: q.limit ?? 50, pageToken: q.skip ? String(q.skip) : '' });
            return {
                commits: r.commits.map(c => ({
                    hash: c.sha, shortHash: c.shortSha, subject: c.subject, author: c.author, authorEmail: c.authorEmail,
                    date: iso(c.committedAt), path: c.file?.path ?? path, status: STATUS_CHAR[c.file?.status ?? FileStatus.UNSPECIFIED] ?? '',
                    ...(c.file?.oldPath ? { oldPath: c.file.oldPath } : {}),
                })),
                hasMore: r.nextPageToken !== '',
            };
        },

        async getFileBlame(repoId: string, path: string) {
            const r = await rpc.blame({ repoId, path });
            return {
                lines: r.lines.map(l => ({ hash: l.sha, text: l.text })),
                commits: Object.fromEntries(r.commits.map(c => [c.sha, {
                    hash: c.sha, shortHash: c.shortSha, subject: c.subject, author: c.author, authorEmail: c.authorEmail,
                    date: iso(c.committedAt), path: c.file?.path ?? path,
                }])),
            };
        },

        async getCommit(repoId: string, hash: string) {
            const r = await rpc.getCommit({ repoId, sha: hash, skipFiles: true });
            return commitJson(r.commit!);
        },

        async listCommitFiles(repoId: string, hash: string) {
            const r = await rpc.getCommit({ repoId, sha: hash });
            return { files: r.files.map(fileJson) };
        },

        async getCommitDiff(repoId: string, hash: string) {
            const r = await rpc.diff({ repoId, source: { case: 'commitSha', value: hash } });
            return { diff: r.diff };
        },

        async getCommitFileDiff(repoId: string, hash: string, path: string, q: { full?: boolean; oldPath?: string } = {}) {
            const r = await rpc.diff({ repoId, path, oldPath: q.oldPath ?? '', full: q.full ?? false, source: { case: 'commitSha', value: hash } });
            return patch(r);
        },

        async getCommitFileDiffContent(repoId: string, hash: string, path: string) {
            return sides(await rpc.diff({ repoId, path, sides: true, source: { case: 'commitSha', value: hash } }), path);
        },

        async getBranchRange(repoId: string, q: { refresh?: boolean; base?: GitRangeBase } = {}) {
            const r = await rpc.compare({ repoId, base: base(q.base), refresh: q.refresh ?? false });
            const mode = { baseMode: baseName(r.base), ...(r.baseFallback ? { baseModeFallback: true as const } : {}) };
            if (r.onBase) {
                return { onDefaultBranch: true as const, branchName: r.branch, ...(r.baseRef ? { baseRef: r.baseRef } : {}), ...mode };
            }
            return {
                baseRef: r.baseRef, headRef: r.headRef, commitCount: r.commitCount, additions: r.additions, deletions: r.deletions,
                mergeBase: r.mergeBase, fileCount: r.fileCount,
                ...(r.branch ? { branchName: r.branch } : {}),
                ...(r.baseSha ? { baseSha: r.baseSha } : {}),
                ...(r.headSha ? { headSha: r.headSha } : {}),
                files: r.files.map(fileJson), commits: r.commits.map(commitJson), ...mode,
            };
        },

        async listBranchRangeFiles(repoId: string, q: { base?: GitRangeBase } = {}) {
            const r = await rpc.compare({ repoId, base: base(q.base) });
            return { files: r.files.map(fileJson) };
        },

        async getBranchRangeFileDiff(repoId: string, path: string, q: { full?: boolean; base?: GitRangeBase } = {}) {
            const r = await rpc.diff({ repoId, path, full: q.full ?? false, source: { case: 'compare', value: base(q.base) } });
            return patch(r, path);
        },

        async getBranchRangeFileDiffContent(repoId: string, path: string, q: { base?: GitRangeBase } = {}) {
            return sides(await rpc.diff({ repoId, path, sides: true, source: { case: 'compare', value: base(q.base) } }), path);
        },

        async listBranches(repoId: string, q: { type?: 'local' | 'remote' | 'all'; limit?: number; offset?: number; search?: string } = {}) {
            const page = async (remote: boolean) => {
                const r = await rpc.listBranches({
                    repoId, remote, pageSize: q.limit ?? 100, pageToken: q.offset ? String(q.offset) : '', query: q.search ?? '',
                });
                return {
                    branches: r.branches.map(b => ({
                        name: b.name, isCurrent: b.current, isRemote: b.remote,
                        ...(b.remoteName ? { remoteName: b.remoteName } : {}),
                        ...(b.lastCommitSubject ? { lastCommitSubject: b.lastCommitSubject } : {}),
                        ...(b.lastCommitAt ? { lastCommitDate: iso(b.lastCommitAt) } : {}),
                    })),
                    totalCount: r.totalCount,
                    hasMore: r.nextPageToken !== '',
                };
            };
            const type = q.type ?? 'all';
            if (type === 'local') {return { local: await page(false) };}
            if (type === 'remote') {return { remote: await page(true) };}
            const [local, remote] = await Promise.all([page(false), page(true)]);
            return { local, remote };
        },

        async getRepoState(repoId: string) {
            return repoState(await status(repoId, { skipBranch: true, skipChanges: true }));
        },

        async getWorkingTreeChanges(repoId: string, options?: { refresh?: boolean }) {
            const r = await status(repoId, { skipBranch: true, refresh: options?.refresh });
            const repositoryName = basename(r.rootPath.replace(/[\\/]+$/, ''));
            return {
                changes: r.changes.map(c => ({
                    filePath: joinRoot(r.rootPath, c.path),
                    ...(c.oldPath ? { originalPath: joinRoot(r.rootPath, c.oldPath), oldPath: joinRoot(r.rootPath, c.oldPath) } : {}),
                    status: STATUS_CHAR[c.status] ?? '',
                    stage: STAGE_NAME[c.stage] ?? '',
                    repositoryRoot: r.rootPath,
                    repositoryName,
                    ...(c.additions || c.deletions || !c.binary ? { additions: c.additions, deletions: c.deletions } : {}),
                    ...(c.binary ? { isBinary: true } : {}),
                })),
                repoState: repoState(r),
                ...(r.untrackedTruncated ? { untrackedTotal: r.untrackedTotal, untrackedTruncated: true } : {}),
            };
        },

        async getWorkingTreeFileDiff(repoId: string, path: string, q: { stage?: string; full?: boolean } = {}) {
            const stage = q.stage === 'staged' ? ChangeStage.STAGED : ChangeStage.UNSTAGED;
            const r = await rpc.diff({ repoId, path, full: q.full ?? false, source: { case: 'stage', value: stage } });
            return patch(r, path);
        },

        async getWorkingTreeFileContent(repoId: string, path: string, stage: GitChangeStage) {
            const value = STAGES[stage] ?? ChangeStage.UNSPECIFIED;
            return sides(await rpc.diff({ repoId, path, sides: true, source: { case: 'stage', value } }), path);
        },

        async getAutoPullStatus(repoId: string) {
            const r = await status(repoId, { skipBranch: true, skipChanges: true });
            const a = r.autoPull;
            if (!a) {return { enabled: false };}
            return {
                enabled: a.enabled,
                ...(a.intervalMinutes ? { intervalMinutes: a.intervalMinutes } : {}),
                ...(a.nextRunAt ? { nextRunAt: iso(a.nextRunAt) } : {}),
                ...(a.lastRunAt ? { lastRunAt: iso(a.lastRunAt) } : {}),
                ...(a.outcome ? { outcome: a.outcome } : {}),
                ...(a.message ? { message: a.message } : {}),
            };
        },

        async getLatestOperation(repoId: string, q: { op?: string } = {}) {
            const r = await rpc.getOperation({ repoId, kind: q.op ?? '' });
            return r.operation ? operationJson(repoId, r.operation) : null;
        },

        async getOperation(repoId: string, jobId: string) {
            const r = await rpc.getOperation({ repoId, id: jobId });
            return operationJson(repoId, r.operation!);
        },
    };
}

export type GitFacade = ReturnType<typeof createGitFacade>;
