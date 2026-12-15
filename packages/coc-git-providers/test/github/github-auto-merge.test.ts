import { describe, expect, it, vi } from 'vitest';
import { classifyAutoMergeRefusal, GitHubPullRequestsAdapter } from '../../src/github/github-pull-requests-adapter';
import { GitHubGraphqlError, runGitHubGraphql } from '../../src/github/github-graphql';
import type { GitHubRestApi } from '../../src/github/rest-client';
import { AutoMergeRefusedError, PullRequestPreconditionError } from '../../src/providers/types';

/** What `octokit.graphql` throws when a 200 response carries `errors`. */
function graphqlResponseError(messages: string[], type = 'UNPROCESSABLE') {
    const errors = messages.map(message => ({ type, message, path: ['enablePullRequestAutoMerge'] }));
    return Object.assign(new Error(`Request failed due to following response errors:\n${messages.map(m => ` - ${m}`).join('\n')}`), {
        name: 'GraphqlResponseError', errors, data: { enablePullRequestAutoMerge: null },
    });
}

const enabled = { enablePullRequestAutoMerge: { pullRequest: { id: 'PR_1', autoMergeRequest: { enabledAt: '2026-12-15T00:00:00Z', mergeMethod: 'SQUASH' } } } };

function make() {
    const octokit = {
        pulls: { get: vi.fn().mockResolvedValue({ data: { node_id: 'PR_1' } }) },
        request: vi.fn(),
        graphql: vi.fn().mockResolvedValue(enabled),
    } as unknown as GitHubRestApi;
    return { octokit, adapter: new GitHubPullRequestsAdapter(octokit, { owner: 'o', repo: 'r' }) };
}

describe('runGitHubGraphql', () => {
    it('throws GitHub\'s own message when a 200 response carries errors', async () => {
        const octokit = { graphql: vi.fn().mockRejectedValue(graphqlResponseError(['First problem', 'Second problem'])) };
        const err = await runGitHubGraphql(octokit, 'query { x }').catch(e => e);
        expect(err).toBeInstanceOf(GitHubGraphqlError);
        expect(err.message).toBe('First problem; Second problem');
        expect(err.errors).toHaveLength(2);
    });

    it('throws when a client hands back the whole body with errors', async () => {
        const octokit = { graphql: vi.fn().mockResolvedValue({ data: null, errors: [{ message: 'Nope' }] }) };
        await expect(runGitHubGraphql(octokit, 'query { x }')).rejects.toMatchObject({ name: 'GitHubGraphqlError', message: 'Nope' });
    });

    it('passes data through and rethrows HTTP errors unchanged', async () => {
        const octokit = { graphql: vi.fn().mockResolvedValueOnce({ viewer: { login: 'me' } }) };
        await expect(runGitHubGraphql(octokit, 'query { viewer { login } }', { a: 1 })).resolves.toEqual({ viewer: { login: 'me' } });
        expect(octokit.graphql).toHaveBeenCalledWith('query { viewer { login } }', { a: 1 });
        const http = Object.assign(new Error('Bad credentials'), { status: 401 });
        octokit.graphql.mockRejectedValueOnce(http);
        await expect(runGitHubGraphql(octokit, 'query { x }')).rejects.toBe(http);
    });
});

describe('GitHub setAutoMerge', () => {
    it('enables with the requested merge method through octokit.graphql, never a raw POST /graphql', async () => {
        const { octokit, adapter } = make();
        await adapter.setAutoMerge('', 42, true, { mergeMethod: 'merge' });
        expect(octokit.pulls.get).toHaveBeenCalledWith({ owner: 'o', repo: 'r', pull_number: 42 });
        const [query, variables] = vi.mocked(octokit.graphql).mock.calls[0];
        expect(query).toContain('enablePullRequestAutoMerge');
        expect(query).toContain('autoMergeRequest');
        expect(variables).toEqual({ id: 'PR_1', m: 'MERGE' });
        expect(octokit.request).not.toHaveBeenCalled();
    });

    it('defaults to squash and disables through the same helper', async () => {
        const { octokit, adapter } = make();
        await adapter.setAutoMerge('', 42, true);
        expect(vi.mocked(octokit.graphql).mock.calls[0][1]).toEqual({ id: 'PR_1', m: 'SQUASH' });
        vi.mocked(octokit.graphql).mockResolvedValueOnce({ disablePullRequestAutoMerge: { pullRequest: { id: 'PR_1' } } });
        await adapter.setAutoMerge('', 42, false);
        expect(vi.mocked(octokit.graphql).mock.calls[1][0]).toContain('disablePullRequestAutoMerge');
        vi.mocked(octokit.graphql).mockRejectedValueOnce(graphqlResponseError(['Could not disable']));
        await expect(adapter.setAutoMerge('', 42, false)).rejects.toMatchObject({ name: 'GitHubGraphqlError', message: 'Could not disable' });
        expect(octokit.request).not.toHaveBeenCalled();
    });

    it('rejects a refusal sent with HTTP 200 instead of reporting success', async () => {
        const { octokit, adapter } = make();
        vi.mocked(octokit.graphql).mockRejectedValueOnce(graphqlResponseError(['Pull request Pull request is in clean status']));
        const err = await adapter.setAutoMerge('', 42, true, { mergeMethod: 'squash' }).catch(e => e);
        expect(err).toBeInstanceOf(AutoMergeRefusedError);
        expect(err).toBeInstanceOf(PullRequestPreconditionError);
        expect(err).toMatchObject({ reason: 'clean', transient: true, message: 'Pull request Pull request is in clean status' });
    });

    it('rejects when GitHub answers without an auto-merge request on the PR', async () => {
        const { octokit, adapter } = make();
        vi.mocked(octokit.graphql).mockResolvedValueOnce({ enablePullRequestAutoMerge: { pullRequest: { id: 'PR_1', autoMergeRequest: null } } });
        await expect(adapter.setAutoMerge('', 42, true)).rejects.toMatchObject({ reason: 'not-enabled', transient: true });
    });

    it('leaves HTTP failures as they are', async () => {
        const { octokit, adapter } = make();
        const http = Object.assign(new Error('Server Error'), { status: 502 });
        vi.mocked(octokit.graphql).mockRejectedValueOnce(http);
        await expect(adapter.setAutoMerge('', 42, true)).rejects.toBe(http);
    });
});

describe('classifyAutoMergeRefusal', () => {
    it.each([
        ['Pull request Pull request is in clean status', 'clean', true],
        ['Pull request is in unknown status', 'not-ready', true],
        ['Pull request Pull request is in has_hooks status', 'not-ready', true],
        ['Pull request Auto merge is not allowed for this repository', 'not-allowed', false],
        ['Pull request Pull request is in draft state', 'draft', false],
        ['Pull request Merge method rebase merging is not allowed on this repository', 'merge-method', false],
        ['Viewer does not have permission to enable auto-merge', 'permission', false],
        ['Something unexpected', 'other', false],
    ])('%s -> %s', (message, reason, transient) => {
        expect(classifyAutoMergeRefusal(message)).toMatchObject({ message, reason, transient });
    });
});
