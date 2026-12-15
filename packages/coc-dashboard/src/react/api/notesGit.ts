/**
 * Git on a repo's notes folder over `GitService` with `notes: true`, aimed at
 * the same server (and through the same fetch) as the clone-aware `CocClient`
 * the caller holds.
 *
 * `notesGit(client)` keeps the old notes-git method names and answers
 * (`NotesGitStatus`, `NotesGitLogResponse`, ...) so the notes UI keeps its
 * result handling. Connect errors throw as plain `Error`s with the server's message.
 */

import { ConnectError } from '@connectrpc/connect';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { ChangeStage, FileStatus, GitService, type Commit, type RunRequestSchema, type RunResponse } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from './coc-client';
import type { NoteFileContentAtRevisionResponse, NoteFileLogResponse, NotesGitAutoCommitStatus, NotesGitCommitResponse, NotesGitDiff, NotesGitLogResponse, NotesGitStatus, NotesGitSyncResponse, RestoreNoteVersionResponse, SaveNoteCheckpointResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { createRpcClient } from './rpc';
import { getWorkspaceSettings, patchWorkspaceSettings } from './settings';

/** Auto-commit interval when none is given: 30 minutes. */
export const DEFAULT_AUTO_COMMIT_INTERVAL_MS = 1_800_000;

type Op = MessageInitShape<typeof RunRequestSchema>['op'];

const STATUS_LETTER: Partial<Record<FileStatus, string>> = {
    [FileStatus.MODIFIED]: 'M', [FileStatus.ADDED]: 'A', [FileStatus.DELETED]: 'D', [FileStatus.RENAMED]: 'R',
    [FileStatus.COPIED]: 'C', [FileStatus.CONFLICTED]: 'U', [FileStatus.UNTRACKED]: '?',
};

/** Longest named checkpoint, as the server's old save-checkpoint route allowed. */
export const MAX_CHECKPOINT_NAME = 200;

export function targetOf(client: CocClient): { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> } {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch };
}

const isoDate = (c: Commit) => (c.committedAt ? timestampDate(c.committedAt).toISOString() : '');

export function notesGit(client: CocClient) {
    const rpc = createRpcClient(GitService, targetOf(client));
    const call = async <T>(work: () => Promise<T>): Promise<T> => {
        try {
            return await work();
        } catch (error) {
            if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
            throw error;
        }
    };
    const run = (repoId: string, op: Op): Promise<RunResponse> => call(() => rpc.run({ repoId, notes: true, op }));

    /** Writes the WORKSPACE setting `notesGit.autoCommit`; the server re-arms its timer at once. */
    const setAutoCommit = (ws: string, autoCommit: { enabled: boolean; intervalMs?: number }) => call(async () => {
        const notes = (await getWorkspaceSettings(ws, client)).notesGit as { enabled?: boolean } & Record<string, unknown> | undefined;
        await patchWorkspaceSettings(ws, { notesGit: { ...notes, enabled: notes?.enabled ?? false, autoCommit } }, client);
    });

    return {
        async getAutoCommitStatus(ws: string): Promise<NotesGitAutoCommitStatus> {
            const s = await call(() => rpc.getStatus({ repoId: ws, notes: true, skipBranch: true, skipChanges: true }));
            const a = s.autoCommit;
            if (!a?.enabled) {return { enabled: false };}
            return {
                enabled: true,
                intervalMs: Number(a.intervalMs),
                lastCommittedAt: a.lastCommittedAt ? timestampDate(a.lastCommittedAt).toISOString() : null,
                lastError: a.error || null,
                ...(a.gitInitialized ? {} : { warning: 'Notes git repository is not initialized. Auto-commit will fail until git init is run.' }),
            };
        },
        async enableAutoCommit(ws: string, intervalMs = DEFAULT_AUTO_COMMIT_INTERVAL_MS): Promise<{ enabled: boolean; intervalMs: number }> {
            const ms = intervalMs > 0 ? intervalMs : DEFAULT_AUTO_COMMIT_INTERVAL_MS;
            await setAutoCommit(ws, { enabled: true, intervalMs: ms });
            return { enabled: true, intervalMs: ms };
        },
        updateAutoCommitInterval(ws: string, intervalMs: number): Promise<{ enabled: boolean; intervalMs: number }> {
            return this.enableAutoCommit(ws, intervalMs);
        },
        async disableAutoCommit(ws: string): Promise<{ deleted: boolean }> {
            await setAutoCommit(ws, { enabled: false });
            return { deleted: true };
        },
        async initializeGit(ws: string): Promise<{ initialized: boolean }> {
            await run(ws, { case: 'init', value: {} });
            return { initialized: true };
        },
        async deinitializeGit(ws: string): Promise<{ deinitialized: boolean }> {
            await run(ws, { case: 'deinit', value: {} });
            return { deinitialized: true };
        },
        async resetFromOrigin(ws: string): Promise<{ reset: boolean; branch: string }> {
            const r = await run(ws, { case: 'resetFromOrigin', value: {} });
            return { reset: r.success, branch: r.branch };
        },
        async syncGit(ws: string): Promise<NotesGitSyncResponse> {
            const r = await run(ws, { case: 'sync', value: {} });
            return { synced: r.success, branch: r.branch, committed: r.committed, pulled: r.pulled, pushed: r.pushed };
        },
        async getGitStatus(ws: string): Promise<NotesGitStatus> {
            const s = await call(() => rpc.getStatus({ repoId: ws, notes: true }));
            const paths = (stage: ChangeStage) => s.changes.filter(c => c.stage === stage).map(c => c.path);
            const hasUpstream = !!s.upstream;
            return {
                initialized: !s.uninitialized,
                branch: s.branch,
                clean: s.changes.length === 0,
                staged: paths(ChangeStage.STAGED),
                unstaged: paths(ChangeStage.UNSTAGED),
                untracked: paths(ChangeStage.UNTRACKED),
                totalChanges: s.changes.length,
                hasUpstream,
                ahead: hasUpstream ? s.ahead : null,
                behind: hasUpstream ? s.behind : null,
            };
        },
        async getGitLog(ws: string, query?: { limit?: number; offset?: number }): Promise<NotesGitLogResponse> {
            const limit = query?.limit ?? 20;
            const offset = query?.offset ?? 0;
            const r = await call(() => rpc.listCommits({ repoId: ws, notes: true, pageSize: limit, pageToken: offset ? String(offset) : '' }));
            return {
                entries: r.commits.map(c => ({ hash: c.sha, shortHash: c.shortSha, message: c.subject, date: isoDate(c), filesChanged: c.filesChanged })),
                limit,
                offset,
            };
        },
        async getGitDiff(ws: string, hash?: string): Promise<NotesGitDiff> {
            const r = await call(() => rpc.diff({ repoId: ws, notes: true, ...(hash ? { source: { case: 'commitSha' as const, value: hash } } : {}) }));
            return { files: r.files.map(f => ({ path: f.path, status: STATUS_LETTER[f.status] ?? 'M', diff: f.diff })) };
        },
        async commitGit(ws: string, message?: string): Promise<NotesGitCommitResponse> {
            const r = await run(ws, { case: 'commit', value: { message: message ?? '' } });
            return r.committed ? { committed: true, hash: r.sha, message: r.message } : { committed: false };
        },
        async getFileLog(ws: string, notePath: string, limit = 50): Promise<NoteFileLogResponse> {
            const r = await call(() => rpc.listCommits({ repoId: ws, notes: true, path: notePath, pageSize: limit }));
            return {
                entries: r.commits.map(c => ({ hash: c.sha, shortHash: c.shortSha, message: c.subject, date: isoDate(c), isNamedCheckpoint: c.checkpoint })),
                path: notePath,
                limit,
            };
        },
        async getFileContentAtRevision(ws: string, hash: string, notePath: string): Promise<NoteFileContentAtRevisionResponse> {
            const r = await call(() => rpc.diff({ repoId: ws, notes: true, sides: true, path: notePath, source: { case: 'commitSha', value: hash } }));
            return { content: r.head?.content ?? '', hash, path: notePath };
        },
        /** A named checkpoint is a commit of just this note, titled `[v] <name>`. */
        async saveCheckpoint(ws: string, notePath: string, name: string): Promise<SaveNoteCheckpointResponse> {
            const trimmed = name.trim();
            if (!trimmed) {throw new Error('Checkpoint name is required');}
            if (trimmed.length > MAX_CHECKPOINT_NAME) {throw new Error(`Checkpoint name must be at most ${MAX_CHECKPOINT_NAME} characters`);}
            const r = await run(ws, { case: 'commit', value: { message: `[v] ${trimmed}`, paths: [notePath] } });
            return { hash: r.sha, message: r.message };
        },
        async restoreVersion(ws: string, notePath: string, hash: string): Promise<RestoreNoteVersionResponse> {
            const r = await run(ws, { case: 'restoreFile', value: { path: notePath, sha: hash } });
            return { mtime: r.mtimeMs };
        },
    };
}

export type NotesGitApi = ReturnType<typeof notesGit>;
