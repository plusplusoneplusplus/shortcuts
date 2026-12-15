/**
 * Repos' git summaries (branch, dirty, ahead/behind) over
 * ProjectService.ListRepos with `git`, aimed at the same server (and through
 * the same fetch) as the `CocClient` the caller holds. Answers in the REST-era
 * git-info shapes.
 */

import { ProjectService, createRepoGitFacade, type RepoGitFacade } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from './coc-client';
import { createRpcClient } from './rpc';

export type { RepoGitFacade as RepoGitApi, RepoGitInfoRecord } from '@plusplusoneplusplus/coc-api';

export function repoGitApi(client: Pick<CocClient, 'options'>): RepoGitFacade {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return createRepoGitFacade(createRpcClient(ProjectService, { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch }));
}
