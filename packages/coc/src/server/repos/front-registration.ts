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
import type { RepoInfo } from './types';

/** What coc-server needs to ask a repo's provider for its pull requests. */
export async function pullRequestScope(dataDir: string, store: ProcessStore | undefined, repo: Pick<RepoInfo, 'id' | 'remoteUrl' | 'localPath'>) {
    const remoteUrl = await resolveWorkspaceRemoteUrl({ id: repo.id, remoteUrl: repo.remoteUrl, rootPath: repo.localPath }, store);
    return {
        dataDir: path.resolve(dataDir),
        tokenStore: githubTokenStoreOptions(dataDir),
        context: { remoteUrl: remoteUrl ?? '', repoId: repo.id },
        localPath: repo.localPath ?? '',
        storageOriginId: resolveCanonicalOriginId({ remoteUrl, workspaceId: repo.id }),
    };
}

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
                return repo ? pullRequestScope(dataDir, store, { id: repoId, remoteUrl: repo.remoteUrl, localPath: repo.localPath }) : null;
            },
        },
    };
}
