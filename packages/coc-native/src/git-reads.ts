/**
 * The Git tab's reads of a checkout: commits, file history, blame, commit
 * files and diffs, the branch range against a base, working-tree changes and
 * their diffs, branches, branch status and the stopped operation.
 *
 * Each read is one call into `rust/core/src/server_git/git_reads.rs`, which
 * also keeps commits, ranges and file contents per workspace until
 * {@link forgetGitReads}. A 400 or 404 rejects with a `RuleError`; a few
 * reads answer empty instead when git fails.
 */

import { logGitService, type BranchStatus, type PaginatedBranchResult, type RepoState } from './branch-service';
import type { GitChange, GitCommitRange, GitRangeBaseMode } from './forge-git-services';
import type { WorkingTreeFileContent } from './git-file-content';
import type { FileBlame, FileHistoryPage } from './git-file-history';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { ruleAnswer } from './rules';

const FUNCTIONS = ['serverGitRead', 'serverGitForgetReads', 'ForgeGitCancellation'] as const;

type NativeGitReadsAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function addon(): NativeGitReadsAddon {
    const loaded = loadNativeAddon() as Partial<NativeGitReadsAddon> | null;
    if (loaded && FUNCTIONS.every(name => typeof loaded[name] === 'function')) {return loaded as NativeGitReadsAddon;}
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the git reads capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export interface CommitJson {
    hash: string;
    shortHash: string;
    subject: string;
    author: string;
    authorEmail: string;
    date: string;
    parentHashes: string[];
    body: string;
}

/** A changed file with its one-letter status. */
export interface GitReadFile {
    path: string;
    status: string;
    additions?: number;
    deletions?: number;
    isBinary?: boolean;
    oldPath?: string;
}

/** `truncated` and `totalLines` are set only when lines were cut. */
export interface GitReadDiff {
    diff: string;
    truncated?: true;
    totalLines?: number;
}

/** The current branch against a base; `onDefaultBranch` when there is no range. */
export type BranchRangeJson = Partial<Omit<GitCommitRange, 'files' | 'baseRef'>> & {
    onDefaultBranch?: true;
    baseRef?: string;
    files?: GitReadFile[];
    /** Absent when the commits could not be read. */
    commits?: CommitJson[];
    baseSha?: string;
    headSha?: string;
};

/** What each read takes and answers. */
export interface GitReads {
    listCommits: [{ limit: number; skip: number; refresh?: boolean; search?: string }, { commits: CommitJson[]; unpushedCount: number; upstream?: string }];
    fileHistory: [{ path: string; limit: number; skip: number }, FileHistoryPage];
    blame: [{ path: string }, FileBlame];
    getCommit: [{ hash: string }, CommitJson];
    commitFiles: [{ hash: string }, { files: GitReadFile[] }];
    commitDiff: [{ hash: string }, GitReadDiff];
    /** `oldPath` pairs a rename; `full` lifts the line limit. */
    commitFileDiff: [{ hash: string; path: string; full?: boolean; oldPath?: string }, GitReadDiff];
    commitFileDiffContent: [{ hash: string; path: string }, WorkingTreeFileContent];
    branchRange: [{ baseMode: GitRangeBaseMode; refresh?: boolean }, BranchRangeJson];
    branchRangeFiles: [{ baseMode: GitRangeBaseMode }, { files: GitReadFile[] }];
    branchRangeDiff: [{ baseMode: GitRangeBaseMode }, GitReadDiff];
    branchRangeFileDiff: [{ path: string; baseMode: GitRangeBaseMode; full?: boolean }, GitReadDiff & { path: string }];
    branchRangeFileDiffContent: [{ path: string; baseMode: GitRangeBaseMode }, WorkingTreeFileContent];
    /** Absolute paths, untracked files capped at 500; `refresh` fails when git status does. */
    changes: [{ refresh?: boolean }, {
        changes: Array<Omit<GitChange, 'status'> & { status: string; oldPath?: string }>;
        repoState: RepoState;
        untrackedTotal?: number;
        untrackedTruncated?: true;
    }];
    workingTreeFileDiff: [{ path: string; oldPath?: string; stage?: string; full?: boolean }, GitReadDiff & { path: string }];
    workingTreeFileContent: [{ path: string; stage?: string }, WorkingTreeFileContent];
    branches: [{ type: string; limit: number; offset: number; search?: string }, { local?: PaginatedBranchResult; remote?: PaginatedBranchResult }];
    branchStatus: [Record<string, never>, BranchStatus | null];
    repoState: [Record<string, never>, RepoState];
}

interface Envelope<T> {
    value: T;
    failed?: string;
    logs: Array<{ message: string; error?: string }>;
}

/** Runs one read. `repo.id` names its cache entries; `signal` stops git. */
export async function readGit<Op extends keyof GitReads>(
    repo: { id: string; rootPath: string }, op: Op, input: GitReads[Op][0], signal?: AbortSignal,
): Promise<GitReads[Op][1]> {
    signal?.throwIfAborted();
    const native = addon();
    const cancellation = signal ? new native.ForgeGitCancellation() : undefined;
    const abort = () => cancellation?.cancel();
    signal?.addEventListener('abort', abort, { once: true });
    let text: string;
    try {
        text = await native.serverGitRead(repo.rootPath, repo.id, op, JSON.stringify(input), cancellation);
    } finally {
        signal?.removeEventListener('abort', abort);
    }
    signal?.throwIfAborted();
    const answer = ruleAnswer<Envelope<GitReads[Op][1]>>(text);
    for (const line of answer.logs) {logGitService('Git', line.message, line.error === undefined ? undefined : new Error(line.error));}
    if (answer.failed !== undefined) {throw new Error(answer.failed);}
    return answer.value;
}

/** Forgets what was read of one workspace, or of all of them. */
export function forgetGitReads(workspaceId?: string): void {
    addon().serverGitForgetReads(workspaceId);
}
