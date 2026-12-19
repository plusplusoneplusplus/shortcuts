/**
 * N-API boundary tests for the git providers wrapper. The Rust behavior is
 * pinned by `rust/core/src/providers/**` tests; these cover what the wrapper
 * adds: host callbacks (HTTP, `az`), error classes, sync calls and dates.
 */

import { describe, expect, it } from 'vitest';

import {
    AutoMergeRefusedError,
    GitHubAuthError,
    ProviderFactory,
    ProviderType,
    createGitHubPullRequestsAdapter,
    emptyAccountsFile,
    fetchGitHubUser,
    githubApiBase,
    listAzureCliAccounts,
    normalizeRulePattern,
    parseAccountRemote,
    parseAzDeviceCodeMessage,
    pollGitHubDeviceFlow,
    resolveAccount,
    startGitHubDeviceFlow,
    type AccountsFetch,
} from '../src/providers';

function fakeFetch(status: number, body: unknown, headers: Record<string, string> = {}): AccountsFetch {
    return async () => ({
        ok: status >= 200 && status < 300,
        status,
        headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
        json: async () => body,
        text: async () => JSON.stringify(body),
    });
}

describe('remote parsing (sync)', () => {
    it('detects and parses remotes', () => {
        expect(ProviderFactory.detectProviderType('git@github.com:o/r.git')).toBe(ProviderType.GitHub);
        expect(ProviderFactory.detectProviderType('https://x.visualstudio.com/p/_git/r')).toBe(ProviderType.ADO);
        expect(ProviderFactory.detectProviderType('https://example.com/a/b')).toBeNull();
        expect(ProviderFactory.parseGitHubRemote('https://github.com/o/r.git')).toEqual({ owner: 'o', repo: 'r' });
        expect(ProviderFactory.parseAdoRemote('https://dev.azure.com/org/proj/_git/_optimized/repo')).toEqual({
            orgUrl: 'https://dev.azure.com/org', project: 'proj', repo: 'repo',
        });
    });

    it('resolves accounts', () => {
        const file = emptyAccountsFile();
        expect(file).toMatchObject({ version: 1, accounts: [], rules: [], bindings: [] });
        expect(parseAccountRemote('git@github.com:Octo/r.git')).toEqual({ host: 'github.com', owner: 'octo', provider: 'github' });
        expect(normalizeRulePattern('GitHub.com/Octo/*')).toBe('github.com/octo');
        expect(resolveAccount(file, { remoteUrl: 'https://github.com/octo/r' })).toEqual({ kind: 'none', host: 'github.com' });
        expect(githubApiBase('ghe.example.com')).toBe('https://ghe.example.com/api/v3');
        expect(parseAzDeviceCodeMessage('To sign in, open https://microsoft.com/devicelogin and enter the code ABC123 to authenticate.'))
            .toEqual({ verificationUri: 'https://microsoft.com/devicelogin', userCode: 'ABC123' });
    });
});

describe('accounts host callbacks', () => {
    it('answers GitHub calls through the caller fetch and rebuilds GitHubAuthError', async () => {
        const user = await fetchGitHubUser({
            token: 't',
            fetch: fakeFetch(200, { login: 'octo', name: 'Octo' }, { 'x-oauth-scopes': 'repo, workflow' }),
        });
        expect(user).toMatchObject({ login: 'octo', name: 'Octo', scopes: ['repo', 'workflow'] });

        const failure = await fetchGitHubUser({ token: 't', fetch: fakeFetch(401, {}) }).catch((e: unknown) => e);
        expect(failure).toBeInstanceOf(GitHubAuthError);
        expect((failure as GitHubAuthError).status).toBe(401);

        const code = await startGitHubDeviceFlow({
            clientId: 'c',
            fetch: fakeFetch(200, { device_code: 'd', user_code: 'u', verification_uri: 'https://github.com/login/device' }),
        });
        expect(code).toEqual({ deviceCode: 'd', userCode: 'u', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 5 });

        expect(await pollGitHubDeviceFlow({ clientId: 'c', deviceCode: 'd', fetch: fakeFetch(200, { error: 'authorization_pending' }) }))
            .toEqual({ state: 'pending' });
    });

    it('lists Azure CLI accounts through the runner', async () => {
        const seen: string[][] = [];
        const accounts = await listAzureCliAccounts(async args => {
            seen.push(args);
            return JSON.stringify([{ id: 'sub', name: 'Sub', tenantId: 'ten', isDefault: true, user: { name: 'a@b.com', type: 'user' } }]);
        });
        expect(seen.length).toBeGreaterThan(0);
        expect(accounts).toEqual([{ upn: 'a@b.com', tenant: 'ten', subscription: 'sub', label: 'Sub', isActive: true }]);
    });
});

describe('services', () => {
    it('exposes the GitHub capabilities', () => {
        const service = createGitHubPullRequestsAdapter({ token: 't', owner: 'o', repo: 'r' });
        for (const method of ['getDiff', 'getChecks', 'submitReview', 'mergePullRequest', 'getViewer']) {
            expect(typeof (service as unknown as Record<string, unknown>)[method]).toBe('function');
        }
        expect(new AutoMergeRefusedError('m', 'clean', false).transient).toBe(false);
    });

    it('returns null for unknown hosts and a missing token without ADO tokens', async () => {
        expect(await ProviderFactory.createPullRequestsService('https://example.com/a/b', { providers: {} })).toBeNull();
        expect(await ProviderFactory.createPullRequestsService('https://github.com/o/r', { providers: {} })).toBeNull();
        const service = await ProviderFactory.createPullRequestsService('https://github.com/o/r', { providers: { github: { token: 't' } } });
        expect(typeof (service as { listPullRequests?: unknown }).listPullRequests).toBe('function');
    });
});
