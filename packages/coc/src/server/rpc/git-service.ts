/**
 * GitService: git on a repo. Reads go through this server's own git routes
 * (status, changes, history, branches, diffs); every write is one `Run` call
 * that drives the git kernel (`BranchService`, `WorkingTreeService`,
 * `GitOperationRunner`) directly. There are no per-op REST routes for writes.
 */

import * as path from 'path';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    BranchSchema, ChangeStage, CommitSchema, FileChangeSchema, FileStatus, GitService, ResetMode,
    type Commit, type FileChange, type RunRequest, type RunResponseSchema,
} from '@plusplusoneplusplus/coc-api';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { BranchService, GitOpsStore, WorkingTreeService, type ProcessStore, type WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { execGitArgsAsync } from '../core/api-handler';
import { APIError } from '../errors';
import { gitCache } from '../git/git-cache';
import { GitOperationRunner, type GitChangeBroadcaster } from '../git/git-operation-runner';
import { gitCharToStatus } from '../git/git-response';
import { resolveWorkingTreePath } from '../git/working-tree-file-content';
import { loopbackJson } from './loopback';
import { NotesGitError, notesGitOps } from '../notes/git/notes-git-ops';
import type { NotesGitTimerManager } from '../notes/git/notes-git-timer-manager';

export interface GitServiceDeps {
    /** This server's own REST base URL; the reads go through its git routes. */
    getLocalBaseUrl: () => string;
    store: ProcessStore;
    /** Where background git jobs are recorded, so the git ops feed can follow them. */
    dataDir?: string;
    getWsServer?: () => GitChangeBroadcaster | undefined;
    /** Stopped around notes sync and reset-from-origin so auto-commit can't race them. */
    notesGitTimerManager?: NotesGitTimerManager;
    /** Reads a working-tree file (an untracked file's diff is its whole text). */
    readRepoBlob?: (repoId: string, path: string) => Promise<{ content: string; encoding: string }>;
}

type RunAnswer = MessageInitShape<typeof RunResponseSchema>;

interface ChangeJson { filePath: string; oldPath?: string; status: string; stage: string; additions?: number; deletions?: number; isBinary?: boolean }
interface CommitJson { hash: string; shortHash: string; subject: string; author: string; date: string; parentHashes: string[]; body?: string }
interface BranchJson { name: string; isCurrent: boolean; isRemote: boolean; lastCommitSubject?: string; lastCommitDate?: string }

const STATUS: Record<string, FileStatus> = {
    M: FileStatus.MODIFIED, A: FileStatus.ADDED, D: FileStatus.DELETED, R: FileStatus.RENAMED,
    C: FileStatus.COPIED, U: FileStatus.CONFLICTED, '?': FileStatus.UNTRACKED,
};
const STAGE: Record<string, ChangeStage> = { staged: ChangeStage.STAGED, unstaged: ChangeStage.UNSTAGED, untracked: ChangeStage.UNTRACKED };
const STAGE_NAME: Partial<Record<ChangeStage, 'staged' | 'unstaged' | 'untracked'>> = {
    [ChangeStage.STAGED]: 'staged', [ChangeStage.UNSTAGED]: 'unstaged', [ChangeStage.UNTRACKED]: 'untracked',
};
const RESET: Record<ResetMode, 'hard' | 'soft' | 'mixed'> = {
    [ResetMode.UNSPECIFIED]: 'hard', [ResetMode.HARD]: 'hard', [ResetMode.SOFT]: 'soft', [ResetMode.MIXED]: 'mixed',
};

const ts = (value: string | undefined) => {
    const date = value ? new Date(value) : undefined;
    return date && Number.isFinite(date.getTime()) ? timestampFromDate(date) : undefined;
};

const query = (params: Record<string, string | number | boolean | undefined>) => {
    const q = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== '' && value !== false) {q.set(key, String(value));}
    }
    const text = q.toString();
    return text ? `?${text}` : '';
};

const required = (value: string, name: string) => {
    if (!value || !value.trim()) {throw new ConnectError(`${name} is required`, Code.InvalidArgument);}
    return value;
};

/** `p` relative to `root` with `/`, when it lies under it; else `p` unchanged. */
export function repoRelative(root: string, p: string): string {
    if (!path.isAbsolute(p)) {return p.replace(/\\/g, '/');}
    const rel = path.relative(root, p);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : p;
}

/** Encodes a repo-relative path for a `/files/<path>/diff` route segment, keeping its slashes. */
const filePath = (p: string) => p.split('/').map(encodeURIComponent).join('/');

export function toFileChange(c: ChangeJson): FileChange {
    return create(FileChangeSchema, {
        path: c.filePath,
        oldPath: c.oldPath ?? '',
        status: STATUS[c.status] ?? FileStatus.UNSPECIFIED,
        stage: STAGE[c.stage] ?? ChangeStage.UNSPECIFIED,
        additions: c.additions ?? 0,
        deletions: c.deletions ?? 0,
        binary: c.isBinary ?? false,
    });
}

export function toCommit(c: CommitJson): Commit {
    return create(CommitSchema, {
        sha: c.hash, shortSha: c.shortHash, subject: c.subject, body: (c.body ?? '').trim(),
        author: c.author, committedAt: ts(c.date), parentShas: c.parentHashes,
    });
}

/** A git kernel outcome as a Run answer: failures keep git's own message. */
function outcome(result: { success?: boolean; error?: string; message?: string; conflicts?: boolean | string[] }): RunAnswer {
    const paths = Array.isArray(result.conflicts) ? result.conflicts : [];
    return {
        success: result.success !== false,
        message: result.error || result.message || '',
        conflicts: result.conflicts === true || paths.length > 0,
        conflictPaths: paths,
    };
}

/** REST-style kernel errors become Connect codes; 409 (an op of that kind is already running) is Aborted. */
function connectError(err: unknown): unknown {
    if (err instanceof ConnectError || !(err instanceof APIError)) {return err;}
    const code = err.statusCode === 400 ? Code.InvalidArgument
        : err.statusCode === 404 ? Code.NotFound
        : err.statusCode === 409 ? Code.Aborted
        : Code.Internal;
    return new ConnectError(err.message, code);
}

export function createGitService(deps: GitServiceDeps): ServiceImpl<typeof GitService> {
    const get = <T>(pathname: string) => loopbackJson<T>(deps.getLocalBaseUrl(), pathname);
    const repo = (id: string) => `/api/repos/${encodeURIComponent(required(id, 'repo_id'))}`;
    const git = (id: string) => `/api/workspaces/${encodeURIComponent(required(id, 'repo_id'))}/git`;
    const branches = new BranchService();
    const workingTree = new WorkingTreeService();
    const gitOpsStore = new GitOpsStore({ dataDir: deps.dataDir });
    const runner = new GitOperationRunner({ gitOpsStore, getWsServer: deps.getWsServer });
    const broadcast = (ws: WorkspaceInfo, reason: string) => deps.getWsServer?.()?.broadcastGitChanged(ws.id, reason);
    const changed = (ws: WorkspaceInfo, reason: string) => { runner.invalidateCache(ws.id); runner.broadcast(ws.id, reason); };

    const workspace = async (id: string): Promise<WorkspaceInfo> => {
        required(id, 'repo_id');
        const ws = (await deps.store.getWorkspaces()).find(w => w.id === id);
        if (!ws) {throw new ConnectError(`repo ${id} not found`, Code.NotFound);}
        return ws;
    };

    /** The notes folder of a repo: its own git repo, answered by notes-git-ops. */
    const notes = async <T>(repoId: string, work: (ops: ReturnType<typeof notesGitOps>) => Promise<T>): Promise<T> => {
        const ws = await workspace(repoId);
        if (!deps.dataDir) {throw new ConnectError('notes git is not available on this server', Code.Unimplemented);}
        try {
            return await work(notesGitOps(deps.dataDir, ws.id, deps.notesGitTimerManager));
        } catch (err) {
            if (err instanceof NotesGitError) {
                const code = { 400: Code.InvalidArgument, 403: Code.PermissionDenied, 404: Code.NotFound, 409: Code.FailedPrecondition, 500: Code.Internal }[err.status];
                throw new ConnectError(err.message, code);
            }
            throw err;
        }
    };
    const notesOnly = new Set(['init', 'deinit', 'sync', 'resetFromOrigin', 'restoreFile']);
    const notesOps = new Set([...notesOnly, 'commit']);

    async function runNotes(repoId: string, op: RunRequest['op']): Promise<RunAnswer> {
        if (!op.case || !notesOps.has(op.case)) {throw new ConnectError(`${op.case ?? 'op'} is not supported on notes`, Code.InvalidArgument);}
        return notes(repoId, async ops => {
            switch (op.case) {
                case 'init': await ops.init(); return { success: true };
                case 'deinit': await ops.deinit(); return { success: true };
                case 'sync': { const r = await ops.sync(); return { success: true, ...r }; }
                case 'resetFromOrigin': { const r = await ops.resetFromOrigin(); return { success: true, branch: r.branch }; }
                case 'restoreFile': { const r = await ops.restoreFile(op.value.path, op.value.sha); return { success: true, mtimeMs: r.mtimeMs }; }
                case 'commit': {
                    const message = op.value.message.trim() ? op.value.message : undefined;
                    const r = await ops.commit(message, op.value.paths);
                    return { success: true, committed: r.committed, sha: r.hash ?? '', message: r.message ?? '' };
                }
                default: throw new ConnectError('op is required', Code.InvalidArgument);
            }
        });
    }

    async function run(ws: WorkspaceInfo, op: RunRequest['op']): Promise<RunAnswer> {
        const root = ws.rootPath;
        if (op.case === 'stage' || op.case === 'unstage' || op.case === 'discard' || op.case === 'deleteUntracked') {
            const paths = op.value.paths;
            if (paths.some(p => !p.trim()) || ((op.case === 'discard' || op.case === 'deleteUntracked') && paths.length === 0)) {
                throw new ConnectError('paths must be non-empty', Code.InvalidArgument);
            }
            // Repo-relative (or absolute inside the repo) paths, made absolute
            // here: the kernel reads a relative path against the server's cwd.
            const resolved = paths.map(p => resolveWorkingTreePath(root, p));
            if (resolved.some(p => !p)) {throw new ConnectError('Path is outside the workspace', Code.InvalidArgument);}
            op.value.paths = resolved as string[];
        }
        switch (op.case) {
            case 'stage': {
                const paths = op.value.paths;
                if (paths.length === 1) {
                    const result = await workingTree.stageFile(root, paths[0]);
                    broadcast(ws, 'stage');
                    return outcome(result);
                }
                const result = await workingTree.stageFiles(root, paths);
                broadcast(ws, 'stage-batch');
                return { success: result.success, fileCount: result.staged, message: result.errors.join(', '), errors: result.errors };
            }
            case 'unstage': {
                const paths = op.value.paths;
                if (paths.length === 1) {
                    const result = await workingTree.unstageFile(root, paths[0]);
                    broadcast(ws, 'unstage');
                    return outcome(result);
                }
                const result = await workingTree.unstageFiles(root, paths);
                broadcast(ws, 'unstage-batch');
                return { success: result.success, fileCount: result.unstaged, message: result.errors.join(', '), errors: result.errors };
            }
            case 'discard': {
                const errors: string[] = [];
                for (const p of op.value.paths) {
                    const result = await workingTree.discardChanges(root, p);
                    if (!result.success) {errors.push(result.error || `discard ${p} failed`);}
                }
                broadcast(ws, 'discard');
                return { success: errors.length === 0, message: errors.join(', '), errors };
            }
            case 'deleteUntracked': {
                const errors: string[] = [];
                for (const p of op.value.paths) {
                    const result = await workingTree.deleteUntrackedFile(root, p);
                    if (!result.success) {errors.push(result.error || `delete ${p} failed`);}
                }
                broadcast(ws, 'delete-untracked');
                return { success: errors.length === 0, message: errors.join(', '), errors };
            }
            case 'discardAll': {
                const result = await workingTree.discardAll(root);
                broadcast(ws, 'discard-all');
                return { success: result.success, fileCount: result.discarded, errors: result.errors, message: result.errors.join('; ') };
            }
            case 'revert': {
                const stage = STAGE_NAME[op.value.stage];
                const expected = op.value.expected.map(row => ({ row, stage: STAGE_NAME[row.stage] }));
                if (!op.value.path || !stage || expected.length === 0 || expected.some(e => !e.stage || !e.row.path || !e.row.status)) {
                    throw new ConnectError('path, stage and expected rows are required', Code.InvalidArgument);
                }
                const paths = [op.value.path, ...op.value.expected.flatMap(row => row.oldPath ? [row.path, row.oldPath] : [row.path])];
                if (paths.some(p => !resolveWorkingTreePath(root, p))) {
                    throw new ConnectError('Path is outside the workspace', Code.InvalidArgument);
                }
                const result = await workingTree.revertChange(root, {
                    filePath: op.value.path,
                    stage,
                    expected: expected.map(({ row, stage: rowStage }) => ({
                        filePath: row.path, stage: rowStage!, status: gitCharToStatus(row.status) as any,
                        ...(row.oldPath ? { originalPath: row.oldPath } : {}),
                    })),
                });
                if (result.success) {broadcast(ws, 'revert');}
                return outcome(result);
            }
            case 'commit': {
                const result = await workingTree.commitChanges(root, required(op.value.message, 'message').trim());
                if (!result.success) {return { success: false, message: result.error || 'Commit failed' };}
                gitCache.invalidateMutable(ws.id);
                broadcast(ws, 'commit');
                return { success: true, sha: result.hash ?? '', fileCount: result.fileCount ?? 0, commitMode: result.mode ?? '' };
            }
            case 'amend': {
                const result = await branches.amendCommitMessage(root, required(op.value.title, 'title'), op.value.body || undefined);
                if (!result.success) {return { success: false, message: result.error || 'Failed to amend commit message' };}
                changed(ws, 'amend');
                return { success: true, sha: result.hash ?? '' };
            }
            case 'branchCreate':
                return outcome(await branches.createBranch(root, required(op.value.name, 'name'), op.value.checkout));
            case 'branchSwitch': {
                const name = required(op.value, 'branch_switch');
                const running = await gitOpsStore.getRunning(ws.id);
                const processes = await deps.store.getAllProcesses({
                    workspaceId: ws.id, status: ['queued', 'running', 'cancelling'],
                    exclude: ['conversation', 'toolCalls'], limit: 1,
                });
                if (running.length || processes.length) {
                    throw new ConnectError('Cannot switch branches while workspace work is active', Code.FailedPrecondition);
                }
                const state = await branches.getRepoState(root);
                if (state.operation !== 'none' || state.conflictFiles.length) {
                    throw new ConnectError('Resolve the current Git operation or conflicts before switching branches', Code.FailedPrecondition);
                }
                const status = await branches.getRepositoryStatus(root);
                if (!status) {throw new ConnectError('Cannot read repository status; branch was not switched', Code.FailedPrecondition);}
                if (status.dirty) {throw new ConnectError('Commit or stash your changes before switching branches', Code.FailedPrecondition);}
                const result = await branches.switchBranch(root, name, { force: false });
                if (result.success) {changed(ws, 'branch-switch');}
                return outcome(result);
            }
            case 'branchRename':
                return outcome(await branches.renameBranch(root, required(op.value.oldName, 'old_name'), required(op.value.newName, 'new_name')));
            case 'branchDelete':
                return outcome(await branches.deleteBranch(root, required(op.value.name, 'name'), op.value.force));
            case 'fetch': {
                const result = op.value.currentBranchOnly
                    ? await branches.fetchCurrentBranch(root)
                    : await branches.fetch(root, op.value.remote || undefined);
                runner.broadcast(ws.id, 'fetch');
                return outcome(result);
            }
            case 'pull': {
                const { rebase, currentBranchOnly } = op.value;
                const { jobId } = await runner.start({
                    workspaceId: ws.id,
                    op: 'pull',
                    rejectIfRunning: 'A pull operation is already running',
                    run: () => currentBranchOnly ? branches.pullCurrentBranch(root, rebase) : branches.pull(root, rebase),
                });
                return { success: true, jobId };
            }
            case 'push': {
                const result = op.value.upToSha
                    ? await branches.pushUpTo(root, op.value.upToSha)
                    : await branches.push(root, op.value.setUpstream);
                runner.broadcast(ws.id, 'push');
                return outcome(result);
            }
            case 'merge': {
                const result = await branches.mergeBranch(root, required(op.value, 'merge'));
                runner.broadcast(ws.id, 'merge');
                return outcome(result);
            }
            case 'stash': {
                const result = await branches.stashChanges(root, op.value.message || undefined);
                runner.broadcast(ws.id, 'stash');
                return outcome(result);
            }
            case 'stashPop': {
                const result = await branches.popStash(root);
                runner.broadcast(ws.id, 'stash-pop');
                return outcome(result);
            }
            case 'reset': {
                const sha = required(op.value.sha, 'sha');
                try {
                    await execGitArgsAsync(['reset', `--${RESET[op.value.mode]}`, sha], root);
                } catch (err: any) {
                    return { success: false, message: 'Failed to reset: ' + (err?.message || 'unknown error') };
                }
                changed(ws, 'reset');
                return { success: true };
            }
            case 'cherryPick': {
                const shas = op.value.shas.map(s => s.trim()).filter(Boolean);
                if (shas.length === 0) {throw new ConnectError('shas is required', Code.InvalidArgument);}
                const targetBranch = op.value.targetBranch.trim() || undefined;
                if (targetBranch && !(await branches.getLocalBranches(root)).some(b => b.name === targetBranch)) {
                    throw new ConnectError('Target branch must be a local branch', Code.InvalidArgument);
                }
                const result = await branches.cherryPick(root, shas[shas.length - 1], { hashes: shas.length > 1 ? shas : undefined, targetBranch });
                if (result.success) {
                    changed(ws, 'cherry-pick');
                    return {
                        success: true, targetBranch: result.targetBranch ?? '', originalBranch: result.originalBranch ?? '',
                        appliedShas: result.appliedHashes ?? [],
                    };
                }
                if (result.dirty) {return { success: false, message: result.message };}
                if (result.conflicts) {
                    return { success: false, conflicts: true, message: result.message || 'Cherry-pick failed; changes were aborted and branch restored.' };
                }
                return { success: false, message: 'Cherry-pick failed: ' + result.message };
            }
            case 'rebaseAutosquash': {
                const { jobId } = await runner.start({
                    workspaceId: ws.id, op: 'rebase-autosquash',
                    rejectIfRunning: 'A rebase-autosquash operation is already running',
                    run: () => branches.rebaseAutosquash(root),
                });
                return { success: true, jobId };
            }
            case 'reword': {
                const sha = required(op.value.sha, 'sha');
                const title = required(op.value.title, 'title');
                const { jobId } = await runner.start({
                    workspaceId: ws.id, op: 'reword', rejectIfRunning: 'A reword operation is already running', invalidateCache: true,
                    run: () => branches.rewordCommit(root, sha, title),
                });
                return { success: true, jobId };
            }
            case 'dropCommit': {
                const sha = required(op.value, 'drop_commit');
                const { jobId } = await runner.start({
                    workspaceId: ws.id, op: 'drop-commit', rejectIfRunning: 'A drop-commit operation is already running', invalidateCache: true,
                    run: () => branches.dropCommit(root, sha),
                });
                return { success: true, jobId };
            }
            case 'continueOperation':
            case 'abortOperation': {
                const { operation } = await branches.getRepoState(root);
                if (operation !== 'merge' && operation !== 'rebase') {
                    throw new ConnectError('No merge or rebase is in progress', Code.FailedPrecondition);
                }
                if (op.case === 'continueOperation') {
                    const { jobId } = await runner.start({
                        workspaceId: ws.id, op: `${operation}-continue`, invalidateCache: true,
                        run: () => operation === 'merge' ? branches.mergeContinue(root) : branches.rebaseContinue(root),
                    });
                    return { success: true, jobId };
                }
                const result = operation === 'merge' ? await branches.mergeAbort(root) : await branches.rebaseAbort(root);
                if (!result.success) {return { success: false, message: result.error || `Failed to abort ${operation}` };}
                changed(ws, `${operation}-abort`);
                return { success: true };
            }
            default:
                throw new ConnectError('op is required', Code.InvalidArgument);
        }
    }

    return {
        async getStatus(req) {
            if (req.notes) {
                return notes(req.repoId, async ops => {
                    const st = await ops.status();
                    const rows = (paths: string[], stage: ChangeStage, status: FileStatus) => paths.map(path => create(FileChangeSchema, { path, stage, status }));
                    return {
                        branch: st.branch,
                        upstream: st.hasUpstream && st.branch ? `origin/${st.branch}` : '',
                        ahead: st.ahead ?? 0,
                        behind: st.behind ?? 0,
                        changes: [
                            ...rows(st.staged, ChangeStage.STAGED, FileStatus.MODIFIED),
                            ...rows(st.unstaged, ChangeStage.UNSTAGED, FileStatus.MODIFIED),
                            ...rows(st.untracked, ChangeStage.UNTRACKED, FileStatus.UNTRACKED),
                        ],
                        uninitialized: !st.initialized,
                    };
                });
            }
            const ws = await workspace(req.repoId);
            const [branch, changes] = await Promise.all([
                get<{ name: string; isDetached: boolean; detachedHash?: string; ahead: number; behind: number; trackingBranch?: string }>(`${git(req.repoId)}/branch-status`),
                get<{ changes: ChangeJson[]; repoState?: { operation?: string }; untrackedTruncated?: boolean }>(`${git(req.repoId)}/changes`),
            ]);
            const operation = changes.repoState?.operation;
            return {
                branch: branch.isDetached ? '' : branch.name,
                detachedSha: branch.isDetached ? branch.detachedHash ?? '' : '',
                upstream: branch.trackingBranch ?? '',
                ahead: branch.ahead,
                behind: branch.behind,
                // The changes route answers absolute paths; the API's are repo-relative.
                changes: changes.changes.map(c => toFileChange({
                    ...c, filePath: repoRelative(ws.rootPath, c.filePath), oldPath: c.oldPath && repoRelative(ws.rootPath, c.oldPath),
                })),
                untrackedTruncated: changes.untrackedTruncated ?? false,
                operation: operation && operation !== 'none' ? operation : '',
            };
        },

        async diff(req) {
            if (req.notes) {
                return notes(req.repoId, async ops => {
                    const result = await ops.diff(req.source.case === 'commitSha' ? req.source.value : undefined);
                    const files = result.files.map(f => ({ path: f.path, status: STATUS[f.status] ?? FileStatus.MODIFIED, diff: f.diff }));
                    if (!req.path) {return { files };}
                    return { diff: files.find(f => f.path === req.path)?.diff ?? '' };
                });
            }
            const path = filePath(required(req.path, 'path'));
            let result: { diff: string; truncated?: boolean };
            if (req.source.case === 'commitSha') {
                result = await get(`${git(req.repoId)}/commits/${encodeURIComponent(req.source.value)}/files/${path}/diff${query({ oldPath: req.oldPath || undefined })}`);
            } else if (req.source.case === 'stage' && req.source.value === ChangeStage.UNTRACKED) {
                // An untracked file has no patch; show its whole text as added lines.
                if (!deps.readRepoBlob) {throw new ConnectError('working-tree reads are not available here', Code.Unimplemented);}
                const blob = await deps.readRepoBlob(req.repoId, req.path).catch((err: unknown) => {
                    throw new ConnectError(err instanceof Error ? err.message : String(err), /not found/i.test(String(err)) ? Code.NotFound : Code.Internal);
                });
                const lines = blob.encoding === 'base64' ? [] : blob.content.replace(/\n$/, '').split('\n');
                result = { diff: blob.encoding === 'base64' ? '' : `--- /dev/null\n+++ b/${req.path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(l => `+${l}`).join('\n')}\n` };
            } else {
                const stage = req.source.case === 'stage' && req.source.value === ChangeStage.STAGED ? 'staged' : undefined;
                result = await get(`${git(req.repoId)}/changes/files/${path}/diff${query({ stage })}`);
            }
            return { diff: result.diff, truncated: result.truncated ?? false };
        },

        async listCommits(req) {
            if (req.notes) {
                return notes(req.repoId, async ops => {
                    const limit = Math.min(req.pageSize > 0 ? req.pageSize : 50, 200);
                    if (req.path) {
                        const versions = await ops.fileLog(req.path, limit);
                        return { commits: versions.map(v => create(CommitSchema, { sha: v.hash, shortSha: v.shortHash, subject: v.message, committedAt: ts(v.date), checkpoint: v.isNamedCheckpoint })) };
                    }
                    const offset = Number.parseInt(req.pageToken || '0', 10) || 0;
                    const entries = await ops.log(Math.min(limit, 100) + 1, offset);
                    const page = entries.slice(0, Math.min(limit, 100));
                    return {
                        commits: page.map(e => create(CommitSchema, { sha: e.hash, shortSha: e.shortHash, subject: e.message, committedAt: ts(e.date), filesChanged: e.filesChanged })),
                        nextPageToken: entries.length > page.length ? String(offset + page.length) : '',
                    };
                });
            }
            const limit = Math.min(req.pageSize > 0 ? req.pageSize : 50, 200);
            const skip = Number.parseInt(req.pageToken || '0', 10) || 0;
            const result = await get<{ commits: CommitJson[]; unpushedCount: number }>(
                `${git(req.repoId)}/commits${query({ limit: limit + 1, skip, search: req.query || undefined })}`);
            const more = result.commits.length > limit;
            return {
                commits: result.commits.slice(0, limit).map(toCommit),
                nextPageToken: more ? String(skip + limit) : '',
                unpushedCount: result.unpushedCount,
            };
        },

        async getCommit(req) {
            if (!/^[a-f0-9]{4,40}$/.test(req.sha)) {throw new ConnectError(`commit ${req.sha} not found`, Code.NotFound);}
            // Both read at once, but the commit's own answer decides the error:
            // the files route answers 400, not 404, for a commit it can't find.
            const [commitRead, filesRead] = await Promise.allSettled([
                get<CommitJson>(`${git(req.repoId)}/commits/${req.sha}`),
                get<{ files: Array<{ path: string; oldPath?: string; status: string; additions?: number; deletions?: number }> }>(`${git(req.repoId)}/commits/${req.sha}/files`),
            ]);
            if (commitRead.status === 'rejected') {throw commitRead.reason;}
            if (filesRead.status === 'rejected') {throw filesRead.reason;}
            const commit = commitRead.value;
            const files = filesRead.value;
            return {
                commit: toCommit(commit),
                files: files.files.map(f => toFileChange({ filePath: f.path, oldPath: f.oldPath, status: f.status, stage: '', additions: f.additions, deletions: f.deletions })),
            };
        },

        async readRevision(req) {
            if (!req.notes) {throw new ConnectError('ReadRevision is only on notes for now; use FileService.GetFile', Code.InvalidArgument);}
            return notes(req.repoId, async ops => ({ content: await ops.readRevision(req.sha, req.path) }));
        },

        async listBranches(req) {
            const type = req.remote ? 'remote' : 'local';
            const result = await get<Partial<Record<'local' | 'remote', { branches: BranchJson[] }>>>(`${git(req.repoId)}/branches${query({ type, limit: 500 })}`);
            return {
                branches: (result[type]?.branches ?? []).map(b => create(BranchSchema, {
                    name: b.name, current: b.isCurrent, remote: b.isRemote,
                    lastCommitSubject: b.lastCommitSubject ?? '', lastCommitAt: ts(b.lastCommitDate),
                })),
            };
        },

        async run(req) {
            if (req.notes) {return runNotes(req.repoId, req.op);}
            if (req.op.case && notesOnly.has(req.op.case)) {throw new ConnectError(`${req.op.case} is only for notes`, Code.InvalidArgument);}
            const ws = await workspace(req.repoId);
            try {
                return await run(ws, req.op);
            } catch (err) {
                throw connectError(err);
            }
        },
    };
}

export function registerGitService(router: ConnectRouter, deps: GitServiceDeps): void {
    router.service(GitService, createGitService(deps));
}
