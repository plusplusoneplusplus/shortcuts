import { describe, expect, it, vi } from 'vitest';
import type { AccountsFetch } from '@plusplusoneplusplus/coc-git-providers';
import { githubRepoOfRemote, githubTokenKind, inspectGitHubToken } from '../../../src/server/accounts/github-token-access';

const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => body, text: async () => '' });

function fakeRepos(push: Record<string, boolean | 'missing'>) {
    return vi.fn<AccountsFetch>(async url => {
        const repo = url.replace('https://api.github.com/repos/', '');
        const value = push[repo];
        if (value === undefined) return reply(404, {});
        return reply(200, value === 'missing' ? {} : { permissions: { push: value } });
    });
}

describe('inspectGitHubToken', () => {
    it('warns about missing classic scopes and a read-only repo, without throwing', async () => {
        const fetch = fakeRepos({ 'acme/app': false });
        const access = await inspectGitHubToken({ token: 'ghp_x', host: 'github.com', scopes: ['public_repo'], repos: ['acme/app'], fetch });
        expect(access).toMatchObject({ tokenKind: 'classic', perRepository: false, scopes: ['public_repo'], repos: [{ repo: 'acme/app', push: 'read-only' }] });
        expect(access.warnings).toEqual([
            'This classic token has no `repo` scope.',
            'This classic token has no `workflow` scope.',
            'This token cannot push to acme/app.',
        ]);
        expect(fetch.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true);
    });

    it('gives no scope warning for a classic token with repo and workflow that can push', async () => {
        const access = await inspectGitHubToken({ token: 'ghp_x', host: 'github.com', scopes: ['repo', 'workflow'], repos: ['acme/app'], fetch: fakeRepos({ 'acme/app': true }) });
        expect(access.warnings).toEqual([]);
        expect(access.repos).toEqual([{ repo: 'acme/app', push: 'can-push' }]);
    });

    it('checks a fine-grained token per repository, not by scope', async () => {
        const access = await inspectGitHubToken({
            token: 'github_pat_x', host: 'github.com', scopes: [], repos: ['acme/a', 'acme/b', 'acme/a', 'acme/c'],
            fetch: fakeRepos({ 'acme/a': true, 'acme/b': false, 'acme/c': 'missing' }),
        });
        expect(access.perRepository).toBe(true);
        expect(access.repos).toEqual([{ repo: 'acme/a', push: 'can-push' }, { repo: 'acme/b', push: 'read-only' }, { repo: 'acme/c', push: 'unknown' }]);
        expect(access.warnings).toEqual(['This token cannot push to acme/b.', 'GitHub did not say whether this token can push to acme/c.']);
    });

    it('turns a failing GitHub call into "unknown"', async () => {
        const fetch = vi.fn<AccountsFetch>(async () => { throw new Error('offline'); });
        const access = await inspectGitHubToken({ token: 'github_pat_x', host: 'github.com', scopes: [], repos: ['acme/a'], fetch });
        expect(access.repos).toEqual([{ repo: 'acme/a', push: 'unknown' }]);
    });
});

describe('githubRepoOfRemote / githubTokenKind', () => {
    it('reads owner/name from https and scp remotes on the host only', () => {
        expect(githubRepoOfRemote('https://github.com/acme/app.git', 'github.com')).toBe('acme/app');
        expect(githubRepoOfRemote('git@github.com:acme/app', 'github.com')).toBe('acme/app');
        expect(githubRepoOfRemote('https://ghe.test/acme/app', 'github.com')).toBeUndefined();
        expect(githubRepoOfRemote('not a url', 'github.com')).toBeUndefined();
    });
    it('tells token kinds by prefix', () => {
        expect(['github_pat_a', 'ghp_a', 'gho_a', 'ghs_a', 'zzz'].map(githubTokenKind)).toEqual(['fine-grained', 'classic', 'oauth', 'app', 'unknown']);
    });
});
