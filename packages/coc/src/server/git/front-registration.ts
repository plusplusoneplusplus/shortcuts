/** What coc-server's Git operations tell and ask this server (`rust/server/src/services/git_run.rs`, `git_worktrees.rs`, `auto_pull.rs`, `repo_status.rs`). */
import { forgetGitReads } from '@plusplusoneplusplus/coc-native';
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../front-events';

export function gitFrontRegistration({ dataDir, store, config, getWsServer }: {
    dataDir: string;
    store: Pick<ProcessStore, 'getWorkspaces'>;
    /** The live config. */
    config: () => Pick<ResolvedCLIConfig, 'features'>;
    /** The page sockets; undefined until they are up. */
    getWsServer: () => { broadcastGitChanged(workspaceId: string, trigger: string): void; broadcastGitInfoRefreshed(workspaceId: string): void } | undefined;
}): FrontRegistration {
    return {
        events: {
            /** The front changed a repo with git; `trigger` names the operation for the open pages. */
            'git-changed': {
                fields: ['repoId', 'trigger'],
                handle: ({ repoId, trigger }) => {
                    forgetGitReads(repoId);
                    getWsServer()?.broadcastGitChanged(repoId, trigger);
                },
            },
            /** The front read a repo's status again and it differs from what the pages were shown. */
            'git-info-refreshed': { fields: ['repoId'], handle: ({ repoId }) => getWsServer()?.broadcastGitInfoRefreshed(repoId) },
        },
        queries: {
            /** Every repo's folder, for the automatic pulls. */
            'auto-pull-repos': async () => ({
                dataDir, repos: (await store.getWorkspaces()).map(({ id, rootPath }) => ({ id, rootPath })),
            }),
            /** Whether runs may have worktrees of their own, and where those are kept. */
            'git-worktrees': async () => ({ enabled: config().features?.gitWorktreeExecution ?? false, dataDir }),
        },
    };
}
