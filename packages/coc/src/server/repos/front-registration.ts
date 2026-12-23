/**
 * What coc-server's PullRequestService asks this server on every call
 * (`rust/server/src/services/pull_request_actions.rs`): the registered repo a
 * pull request call names, the account it uses and its cache key, as
 * `pr-routes.ts` resolves them. Never a token.
 */
import * as path from 'path';
import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { githubTokenStoreOptions } from '../accounts/github-tokens';
import type { FrontRegistration } from '../front-events';
import { resolveWorkspaceRemoteUrl } from './origin-scope';
import type { RepoTreeService } from './tree-service';

export function pullRequestFrontRegistration({ dataDir, store, repoTreeService }: {
    dataDir: string;
    store: ProcessStore;
    repoTreeService: Pick<RepoTreeService, 'resolveRepoRecord'>;
}): FrontRegistration {
    return {
        queries: {
            /** The registered repo a pull request call names; null when there is none. */
            'pull-request-scope': async ({ repoId }) => {
                if (typeof repoId !== 'string' || !repoId) {return undefined;}
                const repo = await repoTreeService.resolveRepoRecord(repoId);
                if (!repo) {return null;}
                const remoteUrl = await resolveWorkspaceRemoteUrl({ id: repoId, remoteUrl: repo.remoteUrl, rootPath: repo.localPath }, store);
                return {
                    dataDir: path.resolve(dataDir),
                    tokenStore: githubTokenStoreOptions(dataDir),
                    context: { remoteUrl: remoteUrl ?? '', repoId },
                    localPath: repo.localPath ?? '',
                    storageOriginId: resolveCanonicalOriginId({ remoteUrl, workspaceId: repoId }),
                };
            },
        },
    };
}
