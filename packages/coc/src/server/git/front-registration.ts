/** What coc-server's GitService tells this server (`rust/server/src/services/git_run.rs`). */
import { forgetGitReads } from '@plusplusoneplusplus/coc-native';
import type { FrontRegistration } from '../front-events';

export function gitFrontRegistration({ getWsServer }: {
    /** The page sockets; undefined until they are up. */
    getWsServer: () => { broadcastGitChanged(workspaceId: string, trigger: string): void } | undefined;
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
        },
    };
}
