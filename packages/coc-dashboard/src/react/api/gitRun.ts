/**
 * Git writes over `GitService.Run`, aimed at the same server (and through the
 * same fetch) as the clone-aware `CocClient` the caller already holds, so a
 * remote clone's stage or push lands on that clone's server.
 *
 * `gitRun(client)` returns the old per-op methods with their old answers
 * (`{ success, error }`, `{ jobId }`, `{ hash }`, ...), so components keep their
 * result handling. A failed git command answers `success: false` with git's
 * message; Connect errors (bad input, a dirty tree, work still running) throw.
 */

import { ConnectError } from '@connectrpc/connect';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { ChangeStage, GitService, ResetMode, type RunRequestSchema, type RunResponse } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import { createRpcClient } from './rpc';

type Op = MessageInitShape<typeof RunRequestSchema>['op'];

/** The answer most git writes had: success plus git's message on failure. */
export interface GitRunResult {
    success: boolean;
    error?: string;
    message?: string;
    conflicts?: boolean;
    errors?: string[];
}

export interface GitRunJobResult extends Partial<GitRunResult> {
    jobId?: string;
}

/** The working-tree row a revert was planned against. */
export interface GitRevertRow {
    filePath: string;
    stage: 'staged' | 'unstaged' | 'untracked' | string;
    status: string;
    originalPath?: string;
}

const STAGES: Record<string, ChangeStage> = { staged: ChangeStage.STAGED, unstaged: ChangeStage.UNSTAGED, untracked: ChangeStage.UNTRACKED };
const RESET_MODES: Record<'hard' | 'soft' | 'mixed', ResetMode> = { hard: ResetMode.HARD, soft: ResetMode.SOFT, mixed: ResetMode.MIXED };

/** The RPC target behind a CocClient: its REST base and its fetch. */
function targetOf(client: CocClient): { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> } {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch };
}

const result = (r: RunResponse): GitRunResult => ({
    success: r.success,
    ...(r.success ? {} : { error: r.message || 'Git operation failed' }),
    ...(r.message ? { message: r.message } : {}),
    ...(r.conflicts ? { conflicts: true } : {}),
    ...(r.errors.length ? { errors: r.errors } : {}),
});

const job = (r: RunResponse): GitRunJobResult => (r.jobId ? { jobId: r.jobId } : result(r));

export function gitRun(client: CocClient) {
    const rpc = createRpcClient(GitService, targetOf(client));
    const run = async (repoId: string, op: Op): Promise<RunResponse> => {
        try {
            return await rpc.run({ repoId, op });
        } catch (error) {
            if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
            throw error;
        }
    };
    const paths = (...p: string[]) => ({ paths: p });

    return {
        stageFile: async (ws: string, filePath: string) => result(await run(ws, { case: 'stage', value: paths(filePath) })),
        unstageFile: async (ws: string, filePath: string) => result(await run(ws, { case: 'unstage', value: paths(filePath) })),
        discardFile: async (ws: string, filePath: string) => result(await run(ws, { case: 'discard', value: paths(filePath) })),
        deleteUntrackedFile: async (ws: string, filePath: string) => result(await run(ws, { case: 'deleteUntracked', value: paths(filePath) })),
        stageFiles: async (ws: string, filePaths: string[]) => result(await run(ws, { case: 'stage', value: paths(...filePaths) })),
        unstageFiles: async (ws: string, filePaths: string[]) => result(await run(ws, { case: 'unstage', value: paths(...filePaths) })),
        async discardAllChanges(ws: string) {
            const r = await run(ws, { case: 'discardAll', value: {} });
            return { success: r.success, discarded: r.fileCount, errors: r.errors };
        },
        async revertWorkingTreeChange(ws: string, request: { filePath: string; stage: string; expected: GitRevertRow[] }) {
            return result(await run(ws, {
                case: 'revert',
                value: {
                    path: request.filePath,
                    stage: STAGES[request.stage] ?? ChangeStage.UNSPECIFIED,
                    expected: request.expected.map(row => ({
                        path: row.filePath, stage: STAGES[row.stage] ?? ChangeStage.UNSPECIFIED, status: row.status, oldPath: row.originalPath ?? '',
                    })),
                },
            }));
        },
        /** Throws when git refuses the commit, like the old route's 400. */
        async commitWorkingTree(ws: string, message: string) {
            const r = await run(ws, { case: 'commit', value: { message } });
            if (!r.success) {throw new Error(r.message || 'Commit failed');}
            return { hash: r.sha, mode: r.commitMode, fileCount: r.fileCount };
        },
        async amend(ws: string, title: string, body?: string) {
            const r = await run(ws, { case: 'amend', value: { title, body: body ?? '' } });
            return r.success ? { hash: r.sha } : { error: r.message || 'Failed to amend commit message' };
        },
        createBranch: async (ws: string, name: string, options?: { checkout?: boolean }) =>
            result(await run(ws, { case: 'branchCreate', value: { name, checkout: options?.checkout ?? false } })),
        switchBranch: async (ws: string, name: string) => result(await run(ws, { case: 'branchSwitch', value: name })),
        renameBranch: async (ws: string, oldName: string, newName: string) =>
            result(await run(ws, { case: 'branchRename', value: { oldName, newName } })),
        deleteBranch: async (ws: string, name: string, options?: { force?: boolean }) =>
            result(await run(ws, { case: 'branchDelete', value: { name, force: options?.force ?? false } })),
        fetch: async (ws: string, options?: { remote?: string; currentBranchOnly?: boolean }) =>
            result(await run(ws, { case: 'fetch', value: { remote: options?.remote ?? '', currentBranchOnly: options?.currentBranchOnly ?? false } })),
        pull: async (ws: string, options?: { rebase?: boolean; currentBranchOnly?: boolean }) =>
            job(await run(ws, { case: 'pull', value: { rebase: options?.rebase ?? false, currentBranchOnly: options?.currentBranchOnly ?? false } })),
        push: async (ws: string, options?: { setUpstream?: boolean }) =>
            result(await run(ws, { case: 'push', value: { setUpstream: options?.setUpstream ?? false, upToSha: '' } })),
        pushTo: async (ws: string, commitHash: string) => result(await run(ws, { case: 'push', value: { setUpstream: false, upToSha: commitHash } })),
        merge: async (ws: string, branch: string) => result(await run(ws, { case: 'merge', value: branch })),
        stash: async (ws: string, message?: string) => result(await run(ws, { case: 'stash', value: { message: message ?? '' } })),
        popStash: async (ws: string) => result(await run(ws, { case: 'stashPop', value: {} })),
        reset: async (ws: string, hash: string, mode: 'hard' | 'soft' | 'mixed' = 'hard') =>
            result(await run(ws, { case: 'reset', value: { sha: hash, mode: RESET_MODES[mode] } })),
        async cherryPick(ws: string, hash: string, options?: { hashes?: string[]; targetBranch?: string }) {
            const r = await run(ws, { case: 'cherryPick', value: { shas: options?.hashes?.length ? options.hashes : [hash], targetBranch: options?.targetBranch ?? '' } });
            return {
                ...result(r),
                ...(r.targetBranch ? { targetBranch: r.targetBranch } : {}),
                ...(r.originalBranch ? { originalBranch: r.originalBranch } : {}),
                ...(r.appliedShas.length ? { appliedHashes: r.appliedShas } : {}),
            };
        },
        rebaseAutosquash: async (ws: string) => job(await run(ws, { case: 'rebaseAutosquash', value: {} })),
        reword: async (ws: string, hash: string, title: string) => job(await run(ws, { case: 'reword', value: { sha: hash, title } })),
        dropCommit: async (ws: string, hash: string) => job(await run(ws, { case: 'dropCommit', value: hash })),
        /** Continue whichever merge or rebase is stopped. */
        continueOperation: async (ws: string) => job(await run(ws, { case: 'continueOperation', value: {} })),
        /** Abort whichever merge or rebase is stopped. */
        abortOperation: async (ws: string) => result(await run(ws, { case: 'abortOperation', value: {} })),
    };
}

export type GitRun = ReturnType<typeof gitRun>;
