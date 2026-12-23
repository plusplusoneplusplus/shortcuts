import { describe, expect, it, vi } from 'vitest';
import { describeGitHubToken, githubRepoOfRemote, type AccountsFetch } from '@plusplusoneplusplus/coc-native';
import { inspectGitHubToken } from '../../../src/server/accounts/github-token-access';

const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => body, text: async () => '' });

type RepoFake = { pack?: number | 'timeout'; push?: boolean | 'missing' };

/** receive-pack answers by `pack`; `GET /repos` answers by `push` (a role flag). */
function fakeRepos(repos: Record<string, RepoFake>) {
    return vi.fn<AccountsFetch>(async url => {
        const pack = url.match(/^https:\/\/github\.com\/(.+)\.git\/info\/refs\?service=git-receive-pack$/);
        if (pack) {
            const v = repos[pack[1]]?.pack;
            if (v === 'timeout') throw new Error('timeout');
            return reply(v ?? 404, {});
        }
        const repo = url.replace('https://api.github.com/repos/', '');
        const value = repos[repo]?.push;
        if (value === undefined) return reply(404, {});
        return reply(200, value === 'missing' ? {} : { permissions: { push: value } });
    });
}

describe('inspectGitHubToken', () => {
    it('warns about missing classic scopes and a read-only repo, without throwing', async () => {
        const fetch = fakeRepos({ 'acme/app': { pack: 403, push: true } });
        const access = await inspectGitHubToken({ token: 'ghp_x', host: 'github.com', scopes: ['public_repo'], repos: ['acme/app'], fetch });
        expect(access).toMatchObject({ tokenKind: 'classic', perRepository: false, scopes: ['public_repo'], repos: [{ repo: 'acme/app', push: 'read-only' }] });
        expect(access.warnings).toEqual([
            'This classic token has no `repo` scope.',
            'This classic token has no `workflow` scope.',
            'This token cannot push to acme/app.',
        ]);
        expect(fetch.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true);
        // The token only goes in a header, never in a URL, and redirects are not followed.
        expect(fetch.mock.calls.every(([url, init]) => !url.includes('ghp_x') && init?.redirect === 'manual')).toBe(true);
    });

    it('gives no scope warning for a classic token with repo and workflow that can push', async () => {
        const access = await inspectGitHubToken({ token: 'ghp_x', host: 'github.com', scopes: ['repo', 'workflow'], repos: ['acme/app'], fetch: fakeRepos({ 'acme/app': { pack: 200 } }) });
        expect(access.warnings).toEqual([]);
        expect(access.repos).toEqual([{ repo: 'acme/app', push: 'can-push' }]);
    });

    it('checks a fine-grained token per repository, not by scope', async () => {
        const access = await inspectGitHubToken({
            token: 'github_pat_x', host: 'github.com', scopes: [], repos: ['acme/a', 'acme/b', 'acme/a', 'acme/c'],
            fetch: fakeRepos({ 'acme/a': { pack: 200 }, 'acme/b': { pack: 403 }, 'acme/c': { pack: 404, push: 'missing' } }),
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

describe('push state', () => {
    const state = async (fake: RepoFake) => (await inspectGitHubToken({ token: 'github_pat_x', host: 'github.com', scopes: [], repos: ['a/b'], fetch: fakeRepos({ 'a/b': fake }) })).repos[0].push;

    it('trusts receive-pack over the repo role: admin role + 403 is read-only', async () => {
        expect(await state({ pack: 403, push: true })).toBe('read-only');
        expect(await state({ pack: 200, push: false })).toBe('can-push');
    });
    it('is unknown for 404, 401 and a timeout, even for an admin role', async () => {
        expect(await state({ pack: 404, push: true })).toBe('unknown');
        expect(await state({ pack: 401, push: true })).toBe('unknown');
        expect(await state({ pack: 'timeout', push: true })).toBe('unknown');
    });
    it('still counts permissions.push === false as read-only when receive-pack says nothing', async () => {
        expect(await state({ pack: 404, push: false })).toBe('read-only');
    });
    it('runs at most 4 checks at once', async () => {
        let active = 0;
        let peak = 0;
        const fetch = vi.fn<AccountsFetch>(async () => {
            active++; peak = Math.max(peak, active);
            await new Promise(r => setTimeout(r, 5));
            active--;
            return reply(200, {});
        });
        const repos = Array.from({ length: 12 }, (_, i) => `a/r${i}`);
        const access = await inspectGitHubToken({ token: 'github_pat_x', host: 'github.com', scopes: [], repos, fetch });
        expect(access.repos).toHaveLength(12);
        expect(peak).toBeLessThanOrEqual(4);
    });
});

describe('githubRepoOfRemote / token kinds', () => {
    it('reads owner/name from https and scp remotes on the host only', () => {
        expect(githubRepoOfRemote('https://github.com/acme/app.git', 'github.com')).toBe('acme/app');
        expect(githubRepoOfRemote('git@github.com:acme/app', 'github.com')).toBe('acme/app');
        expect(githubRepoOfRemote('https://ghe.test/acme/app', 'github.com')).toBeUndefined();
        expect(githubRepoOfRemote('not a url', 'github.com')).toBeUndefined();
    });
    it('tells token kinds by prefix', () => {
        expect(['github_pat_a', 'ghp_a', 'gho_a', 'ghs_a', 'zzz'].map(token => describeGitHubToken(token, [], []).tokenKind)).toEqual(['fine-grained', 'classic', 'oauth', 'app', 'unknown']);
    });
});
