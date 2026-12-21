import { getLogger } from '@plusplusoneplusplus/coc-core';
import { setGitServiceLogger } from '@plusplusoneplusplus/coc-native';

// The branch service lives in coc-native now; its failures still reach the
// process logger, looked up per line so a later `setLogger` applies.
setGitServiceLogger((category, message, error) => getLogger().error(category, message, error));

export {
    GitChangeStatus,
    GitChangeStage,
    GitChange,
    GitChangeCounts,
    GitCommit,
    CommitLoadOptions,
    CommitLoadResult,
    GitCommitFile,
    GitCommentCounts,
    GitCommitRange,
    GitCommitRangeFile,
    GitRangeBaseMode,
    GitRangeConfig,
} from './types';

export {
    STATUS_SHORT,
    STAGE_PREFIX,
    STAGE_LABEL,
} from './constants';

export {
    ExecGitOptions,
    execGitAsync,
    readGitBlob,
    GitBlobTooLargeError,
    ReadGitBlobOptions,
    runGitViaWslBytes,
    runGitViaWsl,
} from './exec';

export { GitLogService } from './git-log-service';
export { loadGitHistory } from './git-history';
export { GitRangeService } from './git-range-service';
export {
    WorkingTreeService,
    workingTreeCommitMode,
    type WorkingTreeCommitMode,
    type WorkingTreeCommitContext,
    type WorkingTreeCommitResult,
} from './working-tree-service';
export {
    getRemoteUrl,
    computeRemoteHash,
    detectRemoteUrl,
} from './remote';
export {
    GitOpsStore,
    GitOpJob,
    GitOpType,
    GitOpStatus,
    GitOpWorkspaceMetadata,
    GitOpServerMetadata,
    GitOpCommitAuthorMetadata,
    GitOpCommitMetadata,
    GitPatchTransferOperationMetadata,
    GitOpMetadata,
    GitOpsStoreOptions,
} from './git-ops-store';

export { addWorktree, removeWorktree, updateSubmodules, worktreeExecutionPath, SUBMODULE_TIMEOUT, WORKTREE_TIMEOUT, type AddWorktreeOptions, type UpdateSubmodulesResult, type WorktreeGitRunner } from './worktrees';
export { createPullRequestGit, pullRequestGit, type InMemoryPickResult, type PullRequestGit, type PullRequestGitRunner } from './pull-request-git';
export { discoverGitRepoRoot } from './discover-repo-root';
