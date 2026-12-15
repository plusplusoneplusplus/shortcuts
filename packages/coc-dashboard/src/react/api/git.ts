/**
 * Git reads of a repo (commits, file history, blame, branch range, working-tree
 * changes, diffs and their full-text sides, branches, git op jobs) and the
 * writes the Run-op wrapper doesn't cover (patch export/apply, rebase reorder,
 * AI commit message, commit chat bindings, worktrees) over
 * `GitService`, aimed at the same server (and through the same fetch) as the
 * clone-aware `CocClient` the caller holds, so a remote clone's reads land on
 * that clone's server.
 *
 * `gitApi(client)` keeps the old `client.git` method names and answers
 * (`GitCommitListResponse`, `GitWorkingTreeChangesResponse`, ...) so the git
 * UI keeps its result handling. Connect errors throw as plain `Error`s with the
 * server's message; a refused write throws the facade's `GitRunError`, which
 * carries the REST `status` and `body`. Other writes are `gitRun(client)` (`./gitRun`).
 */

import { ConnectError } from '@connectrpc/connect';
import { GitService, createGitFacade, type GitFacade } from '@plusplusoneplusplus/coc-api';
import type {
    CleanupWorktreeResponse,
    CocClient,
    GitAsyncJobResponse,
    GitCommitChatBinding,
    GitCommitChatFreshResponse,
    GitCommitChatRebindResponse,
    GitGenerateCommitMessageResponse,
    GitPatchApplyResponse,
    GitPatchExportResponse,
    ListWorktreesResponse,
    GitAutoPullStatusResponse,
    GitBranchesResponse,
    GitBranchRangeFilesResponse,
    GitBranchRangeResponse,
    GitCommit,
    GitCommitFilesResponse,
    GitCommitListResponse,
    GitDiffResponse,
    GitFileBlameResponse,
    GitFileDiffContentResponse,
    GitFileHistoryResponse,
    GitOpJob,
    GitRepoState,
    GitWorkingTreeChangesResponse,
    GitWorkingTreeFileContentResponse,
} from '@plusplusoneplusplus/coc-client';
import { targetOf } from './notesGit';
import { createRpcClient } from './rpc';

/** The old client's answer type for each read. */
interface GitReads {
    listCommits: GitCommitListResponse;
    listFileHistory: GitFileHistoryResponse;
    getFileBlame: GitFileBlameResponse;
    getCommit: GitCommit;
    listCommitFiles: GitCommitFilesResponse;
    getCommitDiff: GitDiffResponse;
    getCommitFileDiff: GitDiffResponse;
    getCommitFileDiffContent: GitFileDiffContentResponse;
    getBranchRange: GitBranchRangeResponse;
    listBranchRangeFiles: GitBranchRangeFilesResponse;
    getBranchRangeFileDiff: GitDiffResponse;
    getBranchRangeFileDiffContent: GitFileDiffContentResponse;
    listBranches: GitBranchesResponse;
    getRepoState: GitRepoState;
    getWorkingTreeChanges: GitWorkingTreeChangesResponse;
    getWorkingTreeFileDiff: GitDiffResponse;
    getWorkingTreeFileContent: GitWorkingTreeFileContentResponse;
    getAutoPullStatus: GitAutoPullStatusResponse;
    getLatestOperation: GitOpJob | null;
    getOperation: GitOpJob;
    exportCommitPatches: GitPatchExportResponse;
    applyCommitPatch: GitPatchApplyResponse;
    rebaseReorder: GitAsyncJobResponse;
    generateCommitMessage: GitGenerateCommitMessageResponse;
    getCommitChatBinding: GitCommitChatBinding;
    createCommitChatBinding: GitCommitChatBinding;
    deleteCommitChatBinding: void;
    rebindCommitChatBinding: GitCommitChatRebindResponse;
    startFreshCommitChat: GitCommitChatFreshResponse;
    listWorktrees: ListWorktreesResponse;
    cleanupWorktree: CleanupWorktreeResponse;
    cloneRepository: { clonedPath: string };
}

export type GitApi = { [K in keyof GitReads]: (...args: Parameters<GitFacade[K]>) => Promise<GitReads[K]> };

export function gitApi(client: CocClient): GitApi {
    const facade = createGitFacade(createRpcClient(GitService, targetOf(client)));
    return new Proxy({} as GitApi, {
        get: (_target, prop) => {
            const method = facade[prop as keyof GitFacade] as ((...args: unknown[]) => Promise<unknown>) | undefined;
            if (typeof method !== 'function') {return undefined;}
            return async (...args: unknown[]) => {
                try {
                    return await method(...args);
                } catch (error) {
                    if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
                    throw error;
                }
            };
        },
    });
}
