/**
 * The one way GitHub adapters run GraphQL.
 *
 * GitHub answers most GraphQL failures with HTTP 200 and an `errors` array, so a
 * caller that only checks the HTTP status (a raw `POST /graphql`) treats a
 * refused mutation as a success. {@link runGitHubGraphql} goes through
 * `octokit.graphql`, which also picks the right endpoint on GitHub Enterprise,
 * and turns any `errors` array into a {@link GitHubGraphqlError} whose message
 * is GitHub's own text.
 */
import type { GitHubRestApi, GitHubRestParams } from './rest-client';

export interface GitHubGraphqlErrorItem {
    type?: string;
    message?: string;
    path?: unknown;
    [key: string]: unknown;
}

/** A GraphQL response that carried `errors`. `message` is GitHub's text, joined with `; `. */
export class GitHubGraphqlError extends Error {
    override readonly name = 'GitHubGraphqlError';
    constructor(message: string, readonly errors: GitHubGraphqlErrorItem[], readonly data?: unknown) {
        super(message);
    }
}

/** GitHub's messages from an `errors` array; empty when there are none. */
export function githubGraphqlErrorMessage(errors: readonly GitHubGraphqlErrorItem[]): string {
    return errors
        .map(e => (typeof e?.message === 'string' ? e.message.trim() : ''))
        .filter(Boolean)
        .join('; ');
}

function graphqlErrorsOf(value: unknown): GitHubGraphqlErrorItem[] | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const errors = (value as { errors?: unknown }).errors;
    return Array.isArray(errors) && errors.length > 0 ? errors as GitHubGraphqlErrorItem[] : undefined;
}

/**
 * Run one GraphQL query or mutation and resolve its `data`. Rejects with a
 * {@link GitHubGraphqlError} carrying GitHub's message when the response has
 * `errors` (even with HTTP 200), and rethrows HTTP/transport errors unchanged
 * so their `status` stays readable.
 */
export async function runGitHubGraphql<T>(
    octokit: Pick<GitHubRestApi, 'graphql'>,
    query: string,
    variables?: GitHubRestParams,
): Promise<T> {
    let data: unknown;
    try {
        data = await octokit.graphql<T>(query, variables);
    } catch (err) {
        const errors = graphqlErrorsOf(err);
        if (!errors) throw err;
        const message = githubGraphqlErrorMessage(errors) || (err instanceof Error ? err.message : 'GitHub GraphQL request failed');
        throw new GitHubGraphqlError(message, errors, (err as { data?: unknown }).data);
    }
    // A client that hands back the whole body (`{ data, errors }`) instead of
    // throwing must not hide the errors either.
    const errors = graphqlErrorsOf(data);
    if (errors) {
        throw new GitHubGraphqlError(githubGraphqlErrorMessage(errors) || 'GitHub GraphQL request failed', errors,
            (data as { data?: unknown }).data);
    }
    return data as T;
}
