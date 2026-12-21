import { getLogger } from '@plusplusoneplusplus/coc-core';
import { setGitServiceLogger } from '@plusplusoneplusplus/coc-native';

// The branch service, git runner, PR git and ops store live in coc-native
// now; their failures and warnings still reach the process logger, looked
// up per line so a later `setLogger` applies.
setGitServiceLogger((category, message, error, level) => {
    if (level === 'warn') getLogger().warn(category, message);
    else getLogger().error(category, message, error);
});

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

export { GitLogService } from './git-log-service';
export { GitRangeService } from './git-range-service';
export {
    WorkingTreeService,
    workingTreeCommitMode,
    type WorkingTreeCommitMode,
    type WorkingTreeCommitContext,
    type WorkingTreeCommitResult,
} from './working-tree-service';

