import { NativeGitHubRestClient } from '@plusplusoneplusplus/coc-native';
import type { GitHubPullRequest, GitHubSearchPrItem } from './types';

/** Octokit's `OctokitResponse`. */
export interface GitHubRestResponse<T = unknown> {
    status: number;
    url: string;
    headers: Record<string, string>;
    data: T;
}

/** Request parameters, exactly as Octokit took them; `undefined` values are dropped. */
export type GitHubRestParams = Record<string, unknown>;

type Endpoint<T = unknown> = (params: GitHubRestParams) => Promise<GitHubRestResponse<T>>;

/**
 * The slice of the Octokit REST surface the GitHub adapters call, with the same
 * method names, parameters and `{ data }` responses. Production uses
 * {@link createGitHubRestApi} (the Rust client in `coc-native`); tests pass a
 * stub with the same shape.
 */
export interface GitHubRestApi {
    pulls: {
        list: Endpoint;
        get: Endpoint<GitHubPullRequest>;
        create: Endpoint;
        update: Endpoint;
        listReviewComments: Endpoint;
        listReviews: Endpoint<unknown[]>;
        listCommits: Endpoint;
        listFiles: Endpoint;
        requestReviewers: Endpoint;
    };
    issues: {
        get: Endpoint;
        create: Endpoint;
        update: Endpoint;
        listComments: Endpoint;
        createComment: Endpoint;
    };
    checks: { listForRef: Endpoint };
    repos: { get: Endpoint; getCombinedStatusForRef: Endpoint; getContent: Endpoint };
    users: { getAuthenticated: Endpoint<{ login: string; [key: string]: unknown }> };
    git: { getBlob: Endpoint<{ content: string; encoding: string }> };
    search: { issuesAndPullRequests: Endpoint<{ items: GitHubSearchPrItem[] }> };
    /** `octokit.request(route, params)`: a raw `'METHOD /path/{var}'` route. */
    request<T = unknown>(route: string, params?: GitHubRestParams): Promise<GitHubRestResponse<T>>;
    /**
     * `octokit.graphql(query, variables)`: resolves the response's `data`;
     * rejects with a `GraphqlResponseError` (`errors`, `data`) when the
     * response carries `errors`, and with a `RequestError` on HTTP failures.
     */
    graphql<T = unknown>(query: string, variables?: GitHubRestParams): Promise<T>;
}

/**
 * A {@link GitHubRestApi} on the native GitHub client. `token` comes from the
 * caller's account resolution; `baseUrl` defaults to `https://api.github.com`.
 */
export function createGitHubRestApi(options: { token?: string; baseUrl?: string }): GitHubRestApi {
    const client = new NativeGitHubRestClient({ token: options.token, baseUrl: options.baseUrl });
    const endpoint = <T = unknown>(name: string): Endpoint<T> => params => client.request<T>(name, params);
    return {
        pulls: {
            list: endpoint('pulls.list'),
            get: endpoint('pulls.get'),
            create: endpoint('pulls.create'),
            update: endpoint('pulls.update'),
            listReviewComments: endpoint('pulls.listReviewComments'),
            listReviews: endpoint('pulls.listReviews'),
            listCommits: endpoint('pulls.listCommits'),
            listFiles: endpoint('pulls.listFiles'),
            requestReviewers: endpoint('pulls.requestReviewers'),
        },
        issues: {
            get: endpoint('issues.get'),
            create: endpoint('issues.create'),
            update: endpoint('issues.update'),
            listComments: endpoint('issues.listComments'),
            createComment: endpoint('issues.createComment'),
        },
        checks: { listForRef: endpoint('checks.listForRef') },
        repos: {
            get: endpoint('repos.get'),
            getCombinedStatusForRef: endpoint('repos.getCombinedStatusForRef'),
            getContent: endpoint('repos.getContent'),
        },
        git: { getBlob: endpoint('git.getBlob') },
        search: { issuesAndPullRequests: endpoint('search.issuesAndPullRequests') },
        users: { getAuthenticated: endpoint('users.getAuthenticated') },
        request: (route, params) => client.request(route, params),
        graphql: (query, variables) => client.graphql(query, variables),
    };
}
