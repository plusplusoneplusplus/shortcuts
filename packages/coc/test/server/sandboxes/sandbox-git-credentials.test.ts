import { describe, it, expect, vi } from 'vitest';
import { createSandboxGitCredentials, isAdoHost } from '../../../src/server/sandboxes/sandbox-git-credentials';

describe('sandbox Git credentials', () => {
    it('knows Azure DevOps hosts', () => {
        expect(isAdoHost('dev.azure.com')).toBe(true);
        expect(isAdoHost('contoso.visualstudio.com')).toBe(true);
        expect(isAdoHost('github.com')).toBe(false);
    });

    it('sends the connected account for the repository URL, else the active Azure CLI token to Azure DevOps', async () => {
        const accountHeader = vi.fn(async ({ remoteUrl }: { remoteUrl: string }) =>
            (remoteUrl.startsWith('https://github.com/acme/') ? 'Authorization: Basic abc' : undefined));
        const creds = createSandboxGitCredentials({ dataDir: '/tmp/x', accountHeader, adoToken: async () => 'tok' });
        expect(await creds.headerFor('github.com', 'https://github.com/acme/app.git')).toBe('Authorization: Basic abc');
        expect(accountHeader).toHaveBeenCalledWith({ remoteUrl: 'https://github.com/acme/app.git' });
        expect(await creds.headerFor('github.com', 'https://github.com/other/app.git')).toBeUndefined();
        expect(await creds.headerFor('dev.azure.com', 'https://dev.azure.com/o/p/_git/r')).toBe('Authorization: Bearer tok');
        expect(await creds.headerFor('git.example.test')).toBeUndefined();
    });

    it('fails instead of falling back when the chosen account is not signed in', async () => {
        const creds = createSandboxGitCredentials({
            dataDir: '/tmp/x',
            accountHeader: async () => { throw new Error('work is not signed in'); },
            adoToken: async () => 'tok',
        });
        await expect(creds.headerFor('dev.azure.com', 'https://dev.azure.com/o/p/_git/r')).rejects.toThrow('not signed in');
        expect(await creds.check('dev.azure.com')).toEqual({ host: 'dev.azure.com', ok: false, how: 'account' });
    });

    it('reports sign-in state per host and caches it for a minute', async () => {
        let t = 0;
        const accountHeader = vi.fn(async ({ remoteUrl }: { remoteUrl: string }) => (remoteUrl === 'https://github.com/' ? 'Authorization: Basic abc' : undefined));
        const creds = createSandboxGitCredentials({
            dataDir: '/tmp/x',
            accountHeader,
            adoToken: async () => { throw new Error('az login needed'); },
            now: () => t,
        });
        expect(await creds.check('dev.azure.com')).toEqual({ host: 'dev.azure.com', ok: false, how: 'az' });
        expect(await creds.check('github.com')).toEqual({ host: 'github.com', ok: true, how: 'account' });
        expect(await creds.check('gitlab.example.test')).toEqual({ host: 'gitlab.example.test', ok: true, how: 'git' });
        const calls = accountHeader.mock.calls.length;
        await creds.check('github.com');
        expect(accountHeader).toHaveBeenCalledTimes(calls);
        t = 61_000;
        await creds.check('github.com');
        expect(accountHeader).toHaveBeenCalledTimes(calls + 1);
    });
});
