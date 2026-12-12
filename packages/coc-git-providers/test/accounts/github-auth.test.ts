import { describe, expect, it, vi } from 'vitest';
import {
    fetchGitHubUser,
    GitHubAuthError,
    githubApiBase,
    pollGitHubDeviceFlow,
    startGitHubDeviceFlow,
    type AccountsFetch,
} from '../../src/accounts';

function reply(status: number, body: unknown, headers: Record<string, string> = {}) {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
        json: async () => body,
    };
}

describe('GitHub device flow', () => {
    it('starts with client id and scopes and maps the response', async () => {
        const fetch = vi.fn<AccountsFetch>().mockResolvedValue(reply(200, {
            device_code: 'dc', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 899, interval: 5,
        }));
        await expect(startGitHubDeviceFlow({ clientId: 'cid', fetch })).resolves.toEqual({
            deviceCode: 'dc', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresIn: 899, interval: 5,
        });
        const [url, init] = fetch.mock.calls[0];
        expect(url).toBe('https://github.com/login/device/code');
        expect(new URLSearchParams(init!.body).get('client_id')).toBe('cid');
        expect(new URLSearchParams(init!.body).get('scope')).toBe('repo read:org workflow');
    });

    it('uses the Enterprise host and surfaces a disabled device flow', async () => {
        const fetch = vi.fn<AccountsFetch>().mockResolvedValue(reply(400, { error: 'device_flow_disabled', error_description: 'Device Flow must be explicitly enabled' }));
        await expect(startGitHubDeviceFlow({ clientId: 'cid', host: 'ghe.test', fetch })).rejects.toThrow(/Device Flow must be explicitly enabled/);
        expect(fetch.mock.calls[0][0]).toBe('https://ghe.test/login/device/code');
    });

    it.each([
        [{ error: 'authorization_pending' }, { state: 'pending' }],
        [{ error: 'slow_down', interval: 10 }, { state: 'pending', interval: 10 }],
        [{ error: 'expired_token' }, { state: 'expired' }],
        [{ error: 'access_denied' }, { state: 'denied' }],
        [{ access_token: 'gho_x', scope: 'repo,read:org' }, { state: 'approved', token: 'gho_x', scopes: ['repo', 'read:org'] }],
        [{ error: 'weird', error_description: 'odd' }, { state: 'error', message: 'odd' }],
    ])('poll %j', async (body, expected) => {
        const fetch = vi.fn<AccountsFetch>().mockResolvedValue(reply(200, body));
        await expect(pollGitHubDeviceFlow({ clientId: 'cid', deviceCode: 'dc', fetch })).resolves.toEqual(expected);
        expect(new URLSearchParams(fetch.mock.calls[0][1]!.body).get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:device_code');
    });

    it('turns a network failure into an error state', async () => {
        const fetch = vi.fn<AccountsFetch>().mockRejectedValue(new Error('offline'));
        await expect(pollGitHubDeviceFlow({ clientId: 'cid', deviceCode: 'dc', fetch })).resolves.toEqual({ state: 'error', message: 'offline' });
    });
});

describe('fetchGitHubUser', () => {
    it('reads login, name, avatar and scopes', async () => {
        const fetch = vi.fn<AccountsFetch>().mockResolvedValue(reply(200, { login: 'octo', name: 'Octo Cat', avatar_url: 'https://a/x.png' }, { 'x-oauth-scopes': 'repo, workflow' }));
        await expect(fetchGitHubUser({ token: 't', fetch })).resolves.toEqual({ login: 'octo', name: 'Octo Cat', avatarUrl: 'https://a/x.png', scopes: ['repo', 'workflow'] });
        expect(fetch.mock.calls[0][0]).toBe('https://api.github.com/user');
        expect(fetch.mock.calls[0][1]!.headers!.Authorization).toBe('Bearer t');
    });

    it('throws a 401 GitHubAuthError for a revoked token', async () => {
        const fetch = vi.fn<AccountsFetch>().mockResolvedValue(reply(401, {}));
        const error = await fetchGitHubUser({ token: 't', host: 'ghe.test', fetch }).catch(e => e);
        expect(error).toBeInstanceOf(GitHubAuthError);
        expect(error.status).toBe(401);
        expect(fetch.mock.calls[0][0]).toBe('https://ghe.test/api/v3/user');
    });

    it('maps API bases', () => {
        expect(githubApiBase('github.com')).toBe('https://api.github.com');
        expect(githubApiBase('ghe.test')).toBe('https://ghe.test/api/v3');
    });
});
