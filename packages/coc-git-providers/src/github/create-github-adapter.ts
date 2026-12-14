import type { IPullRequestsService } from '../providers/interfaces';
import { GitHubPullRequestsAdapter } from './github-pull-requests-adapter';
import { createGitHubRestApi } from './rest-client';

/**
 * Builds the GitHub adapter on the native REST client, so callers never touch
 * the transport.
 */
export function createGitHubPullRequestsAdapter(params: {
    token: string;
    owner: string;
    repo: string;
}): IPullRequestsService {
    return new GitHubPullRequestsAdapter(createGitHubRestApi({ token: params.token }), {
        owner: params.owner,
        repo: params.repo,
    });
}
