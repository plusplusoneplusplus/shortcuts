/**
 * GitService: git on a repo. Reads (status, changes, history, blame, compare,
 * branches, diffs) run through `git/git-read-ops.ts`; every write is one `Run` call that drives the git kernel
 * (`BranchService`, `WorkingTreeService`, `GitOperationRunner`) directly.
 */

import { BranchService, GitHubRateLimitError, RuleError, WorkingTreeService, forgetGitReads, gitStatusFromChar, resolveWorkingTreePath } from '@plusplusoneplusplus/coc-native';
import { cloneInto } from '../git/git-clone';
import { resolveSandboxRepo } from '../sandboxes/sandbox-repo-ids';
import * as path from 'path';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    BranchSchema, ChangeStage, CommitSchema, CompareBase, FileChangeSchema, FileStatus, GitService, NotesAutoCommitStatusSchema, ResetMode,
    type Commit, type FileChange, type RunRequest, type RunResponseSchema,
} from '@plusplusoneplusplus/coc-api';
import type { JsonObject, MessageInitShape } from '@bufbuild/protobuf';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { GitOpsStore, NotesGitError } from '@plusplusoneplusplus/coc-native';
import { execGitArgsAsync } from '../core/api-handler';
import { APIError } from '../errors';
import { GitOperationRunner, type GitChangeBroadcaster } from '../git/git-operation-runner';
import { gitRead } from '../git/git-read-ops';
import type { AutoPullStatus } from '@plusplusoneplusplus/coc-native';
import { GitPatchTransferService } from '../git/git-patch-transfer-service';
import { GitRebaseReorderService, type RebaseReorderQueueBridge } from '../git/git-rebase-reorder-service';
import { generateCommitMessage } from '../git/commit-message-generator';
import { createCommitChatOps, type CommitChatOps } from '../git/commit-chat-ops';
import { resolveDefaultModel } from '../preferences-handler';
import { createWorktreeOps } from '../worktree/worktree-ops';
import type { WorktreeMetadata } from '@plusplusoneplusplus/coc-shared/coc';
import { notesGitOps } from '../notes/git/notes-git-ops';
import { NotesMirrorError, type NotesMirrorOps } from '../sync/notes-mirror-ops';
import type { SyncStatus } from '../sync/sync-engine';
import { ProjectNotFoundError, type ProjectActivityOps } from '../workspaces/project-activity-ops';
import type { NotesAutoCommitState, NotesAutoCommits } from '../notes/git/notes-git-timer-manager';
import { continuePage, offsetOf } from './paging';

export interface GitServiceDeps {
    store: ProcessStore;
    /** Where background git jobs are recorded, so the git ops feed can follow them. */
    dataDir?: string;
    getWsServer?: () => GitChangeBroadcaster | undefined;
    /** Stopped around notes sync and reset-from-origin so auto-commit can't race them. */
    notesGitTimerManager?: NotesAutoCommits;
    /** Answers GetStatus.auto_pull; left out when absent. */
    autoPullManager?: { getStatus(workspaceId: string): AutoPullStatus | Promise<AutoPullStatus> };
    /** Queue that runs Run{rebase_reorder}'s AI task; the op is refused without it. */
    bridge?: RebaseReorderQueueBridge;
    /** The opt-in git worktree execution flag behind ListWorktrees and Run{remove_worktree}. */
    getGitWorktreeExecutionEnabled?: () => boolean;
    /** Virtual workspaces' notes mirrors (GetStatus{notes_mirror}, Run{sync_notes_mirror}); Unimplemented without it. */
    notesMirror?: NotesMirrorOps;
    /** Projects' Pull all (Run{pull_all}); the op is Unimplemented without it. */
    projectActivity?: Pick<ProjectActivityOps, 'pullAll'>;
}

/** One patch source commit in the git-op metadata shape the patch transfer records. */
interface PatchCommitMeta { hash: string; subject?: string; author?: { name?: string; email?: string; date?: string } }

type RunAnswer = MessageInitShape<typeof RunResponseSchema>;

interface ChangeJson { filePath: string; oldPath?: string; status: string; stage: string; additions?: number; deletions?: number; isBinary?: boolean }
interface CommitJson { hash: string; shortHash: string; subject: string; author: string; authorEmail?: string; date: string; parentHashes: string[]; body?: string }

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

const baseMode = (base: CompareBase): 'default-branch' | 'upstream' => base === CompareBase.UPSTREAM ? 'upstream' : 'default-branch';

/** REST-style kernel errors become Connect codes; 409 (an op of that kind is already running) is Aborted. */
function connectError(err: unknown): unknown {
    if (err instanceof ConnectError || !(err instanceof APIError)) {return err;}
    const code = err.statusCode === 400 ? Code.InvalidArgument
        : err.statusCode === 404 ? Code.NotFound
        : err.statusCode === 409 ? Code.Aborted
        : Code.Internal;
    return new ConnectError(err.message, code);
}

/** Runs a read, turning the ops' REST-style errors into Connect codes. */
async function withConnectErrors<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (err) {
        throw connectError(err);
    }
}

/** Notes auto-commit state as NotesAutoCommitStatus. */
export function toAutoCommitStatus(state: NotesAutoCommitState) {
    return create(NotesAutoCommitStatusSchema, {
        enabled: state.enabled,
        intervalMs: BigInt(state.intervalMs),
        lastCommittedAt: state.lastCommittedAt ? timestampFromDate(new Date(state.lastCommittedAt)) : undefined,
        error: state.error ?? '',
        gitInitialized: state.gitInitialized,
    });
}

export function createGitService(deps: GitServiceDeps): ServiceImpl<typeof GitService> {
    const branches = new BranchService();
    const workingTree = new WorkingTreeService();
    const gitOpsStore = new GitOpsStore({ dataDir: deps.dataDir });
    const runner = new GitOperationRunner({ gitOpsStore, getWsServer: deps.getWsServer });
    const broadcast = (ws: WorkspaceInfo, reason: string) => deps.getWsServer?.()?.broadcastGitChanged(ws.id, reason);
    const changed = (ws: WorkspaceInfo, reason: string) => { runner.invalidateCache(ws.id); runner.broadcast(ws.id, reason); };
    const patchTransfer = new GitPatchTransferService({ branchService: branches, store: deps.store, runner });
    const rebaseReorder = new GitRebaseReorderService({ runner, bridge: deps.bridge });
    const worktrees = createWorktreeOps({ store: deps.store, dataDir: deps.dataDir, getGitWorktreeExecutionEnabled: deps.getGitWorktreeExecutionEnabled });
    let commitChatOps: CommitChatOps | undefined;
    const commitChats = () => (commitChatOps ??= createCommitChatOps({ store: deps.store, db: deps.store.getDatabase() }));
    /** The chat bound to a commit; undefined when none or the store has no bindings table. */
    const boundChat = (workspaceId: string, sha: string | undefined): string | undefined => {
        if (!sha || !/^[a-f0-9]{4,40}$/.test(sha)) {return undefined;}
        try { return commitChats().get(workspaceId, sha); } catch { return undefined; }
    };

    const workspace = async (id: string): Promise<WorkspaceInfo> => {
        required(id, 'repo_id');
        const ws = (await deps.store.getWorkspaces()).find(w => w.id === id) ?? resolveSandboxRepo(deps.store, id);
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
    const mirrorOps = () => {
        if (!deps.notesMirror) {throw new ConnectError('notes mirrors are not available on this server', Code.Unimplemented);}
        return deps.notesMirror;
    };
    const notesOnly = new Set(['init', 'deinit', 'sync', 'resetFromOrigin', 'restoreFile']);

    /** Run{pull_all}: every live member of a project, pulled with the unattended safe pull. */
    async function pullAll(projectId: string): Promise<RunAnswer> {
        if (!projectId.trim()) {throw new ConnectError('repo_id (the project id) is required', Code.InvalidArgument);}
        if (!deps.projectActivity) {throw new ConnectError('project pull is not available on this server', Code.Unimplemented);}
        try {
            const results = await deps.projectActivity.pullAll(projectId);
            return {
                success: true,
                memberPulls: results.map(r => ({
                    repoId: r.workspaceId, name: r.name ?? '', outcome: r.outcome, message: r.message ?? '',
                    ...(r.updated !== undefined ? { updated: r.updated } : {}),
                })),
            };
        } catch (err) {
            if (err instanceof ProjectNotFoundError) {throw new ConnectError(err.message, Code.NotFound);}
            throw err;
        }
    }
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

    async function applyPatch(ws: WorkspaceInfo, op: Extract<RunRequest['op'], { case: 'applyPatch' }>['value']): Promise<RunAnswer> {
        const src = op.source;
        const commits: PatchCommitMeta[] = (src?.commits ?? []).map(c => ({
            hash: c.sha,
            ...(c.subject ? { subject: c.subject } : {}),
            author: { name: c.author || undefined, email: c.authorEmail || undefined, date: c.authoredAt ? new Date(Number(c.authoredAt.seconds) * 1000).toISOString() : undefined },
        }));
        const { status, payload } = await patchTransfer.applyPatch(ws, {
            patch: { format: 'format-patch', body: op.patch },
            stashAndContinue: op.stash,
            ...(src?.serverId ? { sourceServer: { id: src.serverId, ...(src.serverLabel ? { label: src.serverLabel } : {}) } } : {}),
            ...(src?.repoId ? { sourceWorkspace: { id: src.repoId, ...(src.repoName ? { name: src.repoName } : {}) } } : {}),
            ...(commits.length ? { sourceCommit: commits[0], sourceCommits: commits } : {}),
            ...(src ? { normalizedSourceRemoteUrl: src.normalizedRemoteUrl || null, sourceRepoName: src.repoSlug || undefined } : {}),
        });
        const p = payload as Record<string, any>;
        if (status === 200) {
            return {
                success: true, sha: p.newCommitHash ?? '', targetBranch: p.targetBranch ?? '', stashed: p.stashed === true,
                appliedCount: p.appliedCount ?? commits.length, jobId: p.operation?.id ?? '',
            };
        }
        return {
            success: false, message: String(p.error ?? 'Patch apply failed'), dirty: p.dirty === true, conflicts: p.conflicts === true,
            stashed: p.stashed === true, appliedCount: p.appliedCount ?? 0, code: typeof p.code === 'string' ? p.code : '',
            conflictPaths: Array.isArray(p.conflictFiles) ? p.conflictFiles : [],
        };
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
                        filePath: row.path, stage: rowStage!, status: gitStatusFromChar(row.status) as any,
                        ...(row.oldPath ? { originalPath: row.oldPath } : {}),
                    })),
                });
                if (result.success) {broadcast(ws, 'revert');}
                return outcome(result);
            }
            case 'commit': {
                const result = await workingTree.commitChanges(root, required(op.value.message, 'message').trim());
                if (!result.success) {return { success: false, message: result.error || 'Commit failed' };}
                forgetGitReads(ws.id);
                broadcast(ws, 'commit');
                return { success: true, sha: result.hash ?? '', fileCount: result.fileCount ?? 0, commitMode: result.mode ?? '' };
            }
            case 'amend': {
                const result = await branches.amendCommitMessage(root, required(op.value.title, 'title'), op.value.body || undefined);
                if (!result.success) {return { success: false, message: result.error || 'Failed to amend commit message' };}
                changed(ws, 'amend');
                return { success: true, sha: result.hash ?? '' };
            }
            case 'branchCreate': {
                const result = await branches.createBranch(root, required(op.value.name, 'name'), op.value.checkout);
                changed(ws, 'branch-create');
                return outcome(result);
            }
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
            case 'branchRename': {
                const result = await branches.renameBranch(root, required(op.value.oldName, 'old_name'), required(op.value.newName, 'new_name'));
                changed(ws, 'branch-rename');
                return outcome(result);
            }
            case 'branchDelete': {
                const result = await branches.deleteBranch(root, required(op.value.name, 'name'), op.value.force);
                changed(ws, 'branch-delete');
                return outcome(result);
            }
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
            case 'rebaseReorder': {
                const { jobId, taskId } = await rebaseReorder.start(ws, op.value.shas);
                return { success: true, jobId, taskId };
            }
            case 'applyPatch':
                return applyPatch(ws, op.value);
            case 'generateMessage': {
                const context = await workingTree.getCommitContext(root);
                const summary = { commitMode: context.mode, fileCount: context.files.length };
                if (context.files.length === 0) {return { success: false, message: 'Nothing to commit', ...summary };}
                const model = op.value.model.trim() || (deps.dataDir ? resolveDefaultModel(deps.dataDir, ws.id, 'quickAsk') : undefined);
                const result = await generateCommitMessage(root, context, { model });
                if (!result.success) {throw new ConnectError(result.error ?? 'Could not write a commit message', result.unavailable ? Code.Unavailable : Code.Internal);}
                return { success: true, generatedMessage: result.message, ...summary };
            }
            case 'bindChat':
                commitChats().bind(ws.id, op.value.sha, op.value.chatId);
                return { success: true, chatId: op.value.chatId };
            case 'unbindChat':
                commitChats().unbind(ws.id, op.value);
                return { success: true };
            case 'rebindChat':
                return { success: true, chatId: await commitChats().rebind(ws.id, op.value.oldSha, op.value.newSha) };
            case 'freshChat':
                return { success: true, chatId: (await commitChats().fresh(ws.id, op.value)) ?? '' };
            case 'removeWorktree': {
                const removed = await worktrees.remove(ws.id, op.value);
                return { success: true, worktree: toWorktree(removed.worktree), alreadyRemoved: removed.alreadyCleaned };
            }
            default:
                throw new ConnectError('op is required', Code.InvalidArgument);
        }
    }

    /** Diff{format_patch}: commits as one format-patch mailbox with the source identity. */
    async function formatPatch(ws: WorkspaceInfo, shas: string[]) {
        if (shas.length === 0) {throw new ConnectError('format_patch.shas is required', Code.InvalidArgument);}
        return withConnectErrors(async () => {
            const out = await patchTransfer.exportPatch(ws, { hashes: shas }) as {
                sourceWorkspace: { id: string; name?: string }; sourceCommits: PatchCommitMeta[];
                normalizedSourceRemoteUrl: string | null; sourceRepoName: string; patch: { body: string };
            };
            return {
                diff: out.patch.body,
                patchSource: {
                    repoId: out.sourceWorkspace.id, repoName: out.sourceWorkspace.name ?? '',
                    normalizedRemoteUrl: out.normalizedSourceRemoteUrl ?? '', repoSlug: out.sourceRepoName,
                    commits: out.sourceCommits.map(c => ({
                        sha: c.hash, subject: c.subject ?? '', author: c.author?.name ?? '', authorEmail: c.author?.email ?? '',
                        authoredAt: ts(c.author?.date),
                    })),
                },
            };
        });
    }

    return {
        async getStatus(req) {
            if (req.notesMirror) {
                return { notesMirror: notesMirrorOf(await mirrorCall(() => mirrorOps().getStatus(required(req.repoId, 'repo_id')))) };
            }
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
                        autoCommit: deps.notesGitTimerManager && deps.dataDir
                            ? toAutoCommitStatus(await deps.notesGitTimerManager.status(req.repoId, deps.dataDir))
                            : undefined,
                    };
                });
            }
            const ws = await workspace(req.repoId);
            return withConnectErrors(async () => {
                const [branch, changes] = await Promise.all([
                    req.skipBranch ? undefined : gitRead(ws, 'branchStatus', {}),
                    req.skipChanges ? gitRead(ws, 'repoState', {}).then(repoState => ({ changes: [], repoState, untrackedTotal: undefined, untrackedTruncated: undefined })) : gitRead(ws, 'changes', { refresh: req.refresh }),
                ]);
                const { operation, conflictFiles } = changes.repoState;
                const auto = await deps.autoPullManager?.getStatus(ws.id);
                return {
                    branch: branch && !branch.isDetached ? branch.name : '',
                    detachedSha: branch?.isDetached ? branch.detachedHash ?? '' : '',
                    upstream: branch?.trackingBranch ?? '',
                    ahead: branch?.ahead ?? 0,
                    behind: branch?.behind ?? 0,
                    dirty: branch?.hasUncommittedChanges ?? false,
                    // The change list is absolute; the API's paths are repo-relative.
                    changes: changes.changes.map(c => toFileChange({
                        ...c, filePath: repoRelative(ws.rootPath, c.filePath), oldPath: c.oldPath && repoRelative(ws.rootPath, c.oldPath),
                    })),
                    untrackedTruncated: changes.untrackedTruncated === true,
                    untrackedTotal: changes.untrackedTotal ?? 0,
                    operation: operation && operation !== 'none' ? operation : '',
                    conflictPaths: conflictFiles ?? [],
                    rootPath: ws.rootPath,
                    ...(auto ? {
                        autoPull: {
                            enabled: auto.enabled, intervalMinutes: auto.intervalMinutes ?? 0,
                            nextRunAt: ts(auto.nextRunAt), lastRunAt: ts(auto.lastRunAt),
                            outcome: auto.outcome ?? '', message: auto.message ?? '',
                        },
                    } : {}),
                };
            });
        },

        async diff(req, ctx) {
            if (req.notes) {
                return notes(req.repoId, async ops => {
                    if (req.sides) {
                        if (req.source.case !== 'commitSha') {throw new ConnectError('notes sides need commit_sha', Code.InvalidArgument);}
                        const content = await ops.readRevision(req.source.value, required(req.path, 'path'));
                        return { head: { content, ref: req.source.value, exists: true } };
                    }
                    const result = await ops.diff(req.source.case === 'commitSha' ? req.source.value : undefined);
                    const files = result.files.map(f => ({ path: f.path, status: STATUS[f.status] ?? FileStatus.MODIFIED, diff: f.diff }));
                    if (!req.path) {return { files };}
                    return { diff: files.find(f => f.path === req.path)?.diff ?? '' };
                });
            }
            const ws = await workspace(req.repoId);
            if (req.source.case === 'formatPatch') {return formatPatch(ws, req.source.value.shas);}
            const signal = ctx.signal;
            const source = req.source;
            const stage = source.case === 'stage' ? STAGE_NAME[source.value] : undefined;
            if (source.case === 'stage' && !stage) {throw new ConnectError('stage must be STAGED, UNSTAGED or UNTRACKED', Code.InvalidArgument);}
            if (!source.case) {throw new ConnectError('stage, commit_sha, compare or format_patch is required', Code.InvalidArgument);}
            const base = source.case === 'compare' ? baseMode(source.value) : 'default-branch';
            return withConnectErrors(async () => {
                if (req.sides) {
                    const path = required(req.path, 'path');
                    const content = source.case === 'commitSha' ? await gitRead(ws, 'commitFileDiffContent', { hash: source.value, path })
                        : source.case === 'compare' ? await gitRead(ws, 'branchRangeFileDiffContent', { path, baseMode: base })
                        : await gitRead(ws, 'workingTreeFileContent', { path, stage });
                    return {
                        base: content.base, head: content.head, binary: content.binary, tooLarge: content.tooLarge,
                        language: content.language, headMatchesWorkingCopy: content.modifiedMatchesWorkingCopy === true,
                    };
                }
                let result: { diff: string; truncated?: boolean; totalLines?: number };
                if (source.case === 'commitSha') {
                    result = req.path
                        ? await gitRead(ws, 'commitFileDiff', { hash: source.value, path: req.path, full: req.full, oldPath: req.oldPath || undefined }, signal)
                        : await gitRead(ws, 'commitDiff', { hash: source.value }, signal);
                } else if (source.case === 'compare') {
                    result = req.path
                        ? await gitRead(ws, 'branchRangeFileDiff', { path: req.path, full: req.full, baseMode: base }, signal)
                        : await gitRead(ws, 'branchRangeDiff', { baseMode: base }, signal);
                } else if (stage === 'untracked') {
                    // An untracked file has no patch; show its whole text as added lines.
                    const path = required(req.path, 'path');
                    const content = await gitRead(ws, 'workingTreeFileContent', { path, stage: 'untracked' });
                    const rel = repoRelative(ws.rootPath, path);
                    const lines = content.binary || content.tooLarge ? [] : content.head.content.replace(/\n$/, '').split('\n');
                    result = { diff: lines.length ? `--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(l => `+${l}`).join('\n')}\n` : '' };
                } else {
                    result = await gitRead(ws, 'workingTreeFileDiff', { path: required(req.path, 'path'), oldPath: req.oldPath || undefined, stage, full: req.full }, signal);
                }
                return { diff: result.diff, truncated: result.truncated ?? false, totalLines: result.totalLines ?? 0 };
            });
        },

        async listCommits(req) {
            if (req.notes) {
                return notes(req.repoId, async ops => {
                    const limit = Math.min(req.pageSize > 0 ? req.pageSize : 50, 200);
                    if (req.path) {
                        const versions = await ops.fileLog(req.path, limit);
                        return { commits: versions.map(v => create(CommitSchema, { sha: v.hash, shortSha: v.shortHash, subject: v.message, committedAt: ts(v.date), checkpoint: v.isNamedCheckpoint })) };
                    }
                    const offset = offsetOf(req.pageToken);
                    const entries = await ops.log(Math.min(limit, 100) + 1, offset);
                    const page = entries.slice(0, Math.min(limit, 100));
                    return {
                        commits: page.map(e => create(CommitSchema, { sha: e.hash, shortSha: e.shortHash, subject: e.message, committedAt: ts(e.date), filesChanged: e.filesChanged })),
                        nextPageToken: continuePage(offset, page.length, entries.length > page.length),
                    };
                });
            }
            const ws = await workspace(req.repoId);
            const limit = Math.min(req.pageSize > 0 ? req.pageSize : 50, 200);
            const skip = offsetOf(req.pageToken);
            return withConnectErrors(async () => {
                if (req.path) {
                    const page = await gitRead(ws, 'fileHistory', { path: req.path, limit, skip: Math.min(skip, 10_000) });
                    return {
                        commits: page.commits.map(c => create(CommitSchema, {
                            ...toCommit({ ...c, parentHashes: [] }), authorEmail: c.authorEmail ?? '',
                            file: toFileChange({ filePath: c.path, oldPath: c.oldPath, status: c.status, stage: '' }),
                        })),
                        nextPageToken: continuePage(skip, limit, page.hasMore),
                    };
                }
                const result = await gitRead(ws, 'listCommits', { limit: limit + 1, skip, refresh: req.refresh, search: req.query || undefined });
                return {
                    commits: result.commits.slice(0, limit).map(c => create(CommitSchema, { ...toCommit(c), authorEmail: c.authorEmail ?? '' })),
                    nextPageToken: continuePage(skip, limit, result.commits.length > limit),
                    unpushedCount: result.unpushedCount,
                    upstream: result.upstream ?? '',
                };
            });
        },

        async getCommit(req) {
            if (!/^[a-f0-9]{4,40}$/.test(req.sha)) {throw new ConnectError(`commit ${req.sha} not found`, Code.NotFound);}
            const ws = await workspace(req.repoId);
            return withConnectErrors(async () => {
                // Both read at once, but the commit's own answer decides the error:
                // the files read answers 400, not 404, for a commit it can't find.
                const [commitRead, filesRead] = await Promise.allSettled([
                    gitRead(ws, 'getCommit', { hash: req.sha }),
                    req.skipFiles ? Promise.resolve({ files: [] }) : gitRead(ws, 'commitFiles', { hash: req.sha }),
                ]);
                if (commitRead.status === 'rejected') {throw commitRead.reason;}
                if (filesRead.status === 'rejected') {throw filesRead.reason;}
                const chatId = boundChat(ws.id, commitRead.value.hash) ?? boundChat(ws.id, req.sha) ?? '';
                return {
                    commit: create(CommitSchema, { ...toCommit(commitRead.value), authorEmail: commitRead.value.authorEmail, chatId }),
                    files: filesRead.value.files.map(f =>
                        toFileChange({ filePath: f.path, oldPath: f.oldPath, status: f.status, stage: '', additions: f.additions, deletions: f.deletions })),
                };
            });
        },

        async compare(req, ctx) {
            const ws = await workspace(req.repoId);
            return withConnectErrors(async () => {
                const range = await gitRead(ws, 'branchRange', { refresh: req.refresh, baseMode: baseMode(req.base) }, ctx.signal);
                const base = range.baseMode === 'upstream' ? CompareBase.UPSTREAM : CompareBase.DEFAULT_BRANCH;
                if (range.onDefaultBranch) {
                    return { onBase: true, branch: range.branchName ?? '', baseRef: range.baseRef ?? '', base, baseFallback: range.baseModeFallback === true };
                }
                return {
                    branch: range.branchName ?? '', baseRef: range.baseRef, headRef: range.headRef,
                    baseSha: range.baseSha ?? '', headSha: range.headSha ?? '', mergeBase: range.mergeBase ?? '',
                    commitCount: range.commitCount ?? 0, additions: range.additions ?? 0, deletions: range.deletions ?? 0, fileCount: range.files?.length ?? 0,
                    files: (range.files ?? []).map(f =>
                        toFileChange({ filePath: f.path, oldPath: f.oldPath, status: f.status, stage: '', additions: f.additions, deletions: f.deletions })),
                    commits: (range.commits ?? []).map(c => create(CommitSchema, { ...toCommit(c), authorEmail: c.authorEmail ?? '' })),
                    base, baseFallback: range.baseModeFallback === true,
                };
            });
        },

        async blame(req) {
            const ws = await workspace(req.repoId);
            return withConnectErrors(async () => {
                const blame = await gitRead(ws, 'blame', { path: required(req.path, 'path') });
                return {
                    lines: blame.lines.map(l => ({ sha: l.hash, text: l.text })),
                    commits: Object.values(blame.commits).map(c => create(CommitSchema, {
                        ...toCommit({ ...c, parentHashes: [] }), authorEmail: c.authorEmail ?? '',
                        file: toFileChange({ filePath: c.path, status: '', stage: '' }),
                    })),
                };
            });
        },

        async listBranches(req) {
            const ws = await workspace(req.repoId);
            const limit = Math.min(req.pageSize > 0 ? req.pageSize : 100, 500);
            const offset = offsetOf(req.pageToken);
            return withConnectErrors(async () => {
                const type = req.remote ? 'remote' : 'local';
                const result = await gitRead(ws, 'branches', { type, limit, offset, search: req.query || undefined });
                const page = result[type];
                const branchList = page?.branches ?? [];
                return {
                    branches: branchList.map(b => create(BranchSchema, {
                        name: b.name, current: b.isCurrent, remote: b.isRemote, remoteName: b.remoteName ?? '',
                        lastCommitSubject: b.lastCommitSubject ?? '', lastCommitAt: ts(b.lastCommitDate),
                    })),
                    totalCount: page?.totalCount ?? branchList.length,
                    nextPageToken: continuePage(offset, branchList.length, page?.hasMore === true),
                };
            });
        },

        async getOperation(req) {
            const ws = await workspace(req.repoId);
            const job = req.id ? await gitOpsStore.getById(ws.id, req.id) : await gitOpsStore.getLatest(ws.id, (req.kind || undefined) as any);
            if (!job) {
                if (req.id) {throw new ConnectError(`git operation ${req.id} not found`, Code.NotFound);}
                return {};
            }
            return {
                operation: {
                    id: job.id, kind: job.op, status: job.status, startedAt: ts(job.startedAt), finishedAt: ts(job.finishedAt),
                    output: job.output ?? '', error: job.error ?? '',
                    ...(job.metadata ? { metadata: JSON.parse(JSON.stringify(job.metadata)) as JsonObject } : {}),
                },
            };
        },

        async listWorktrees(req) {
            const ws = await workspace(req.repoId);
            return { worktrees: (await worktrees.list(ws.id)).map(toWorktree) };
        },

        async run(req) {
            if (req.notes) {return runNotes(req.repoId, req.op);}
            if (req.op.case && notesOnly.has(req.op.case)) {throw new ConnectError(`${req.op.case} is only for notes`, Code.InvalidArgument);}
            if (req.op.case === 'clone') {return clone(req.op.value);}
            if (req.op.case === 'pullAll') {return pullAll(req.repoId);}
            if (req.op.case === 'syncNotesMirror') {
                return { success: true, notesMirror: notesMirrorOf(await mirrorCall(() => mirrorOps().sync(required(req.repoId, 'repo_id')))) };
            }
            const ws = await workspace(req.repoId);
            try {
                return await run(ws, req.op);
            } catch (err) {
                throw connectError(err);
            }
        },
    };
}

const MIRROR_CODES: Record<NotesMirrorError['status'], Code> = { 400: Code.FailedPrecondition, 404: Code.NotFound, 500: Code.Internal };

async function mirrorCall<T>(work: () => T | Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (err) {
        if (err instanceof NotesMirrorError) {throw new ConnectError(err.message, MIRROR_CODES[err.status]);}
        throw err;
    }
}

function notesMirrorOf(s: SyncStatus) {
    const r = s.reconcileReport;
    const res = s.lastResolution;
    return {
        enabled: s.enabled, inProgress: s.inProgress, lastSyncTime: ts(s.lastSyncTime ?? undefined), lastError: s.lastError ?? '',
        reconcileInProgress: s.reconcileInProgress, pushPending: s.pushPending, lastPushError: s.lastPushError ?? '',
        reconcileReport: r ? {
            counts: { ...r.counts }, total: r.total, combined: r.combined, flagged: r.flagged,
            backupTag: r.backupTag ?? '', mergedCommit: r.mergedCommit, reconciledAt: ts(r.reconciledAt),
        } : undefined,
        lastResolution: res ? { resolvedAt: ts(res.resolvedAt), files: res.files, commit: res.commit } : undefined,
    };
}

/** Run{clone}: clone into a folder on this server; not tied to a repo. git's own error reaches the caller verbatim. */
async function clone(op: { url: string; parentDir: string; dirName: string }) {
    if (!op.url.trim() || !op.parentDir.trim()) {throw new ConnectError('url and parent_dir are required', Code.InvalidArgument);}
    try {
        return { success: true, clonedPath: await cloneInto(op) };
    } catch (err) {
        if (err instanceof RuleError) {throw new ConnectError(err.message, Code.InvalidArgument);}
        throw new ConnectError(err instanceof Error ? err.message : String(err), err instanceof GitHubRateLimitError ? Code.ResourceExhausted : Code.Internal);
    }
}

function toWorktree(w: WorktreeMetadata) {
    return {
        id: w.id, path: w.path, branch: w.branch, baseRef: w.baseRef ?? '', baseSha: w.baseSha, createdAt: ts(w.createdAt),
        sourceDirty: w.sourceDirty, sourceDirtyWarning: w.sourceDirtyWarning ?? '', chatId: w.processId ?? '',
        ralphSessionId: w.ralphSessionId ?? '', status: w.status, cleanedAt: ts(w.cleanedAt),
    };
}

export function registerGitService(router: ConnectRouter, deps: GitServiceDeps): void {
    router.service(GitService, createGitService(deps));
}
