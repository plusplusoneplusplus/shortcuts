/**
 * Git reads of a repo (commits, file history, blame, branch range, working-tree
 * changes, diffs and their full-text sides, branches, git op jobs) over
 * `GitService`, aimed at the same server (and through the same fetch) as the
 * clone-aware `CocClient` the caller holds, so a remote clone's reads land on
 * that clone's server.
 *
 * `gitApi(client)` keeps the old `client.git` method names and answers
 * (`GitCommitListResponse`, `GitWorkingTreeChangesResponse`, ...) so the git
 * UI keeps its result handling. Connect errors throw as plain `Error`s with the
 * server's message. Writes are `gitRun(client)` (`./gitRun`).
 */

import { ConnectError } from '@connectrpc/connect';
import { GitService, createGitFacade, type GitFacade } from '@plusplusoneplusplus/coc-api';
import type {
    CocClient,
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
