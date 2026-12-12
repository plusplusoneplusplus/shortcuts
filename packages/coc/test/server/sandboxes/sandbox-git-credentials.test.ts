import { describe, it, expect, vi } from 'vitest';
import { createSandboxGitCredentials, isAdoHost } from '../../../src/server/sandboxes/sandbox-git-credentials';

describe('sandbox Git credentials', () => {
    it('knows Azure DevOps hosts', () => {
        expect(isAdoHost('dev.azure.com')).toBe(true);
        expect(isAdoHost('contoso.visualstudio.com')).toBe(true);
        expect(isAdoHost('github.com')).toBe(false);
    });

    it('sends an Azure CLI bearer header to Azure DevOps only', async () => {
        const creds = createSandboxGitCredentials({ dataDir: '/tmp/x', adoToken: async () => 'tok', ghSignedIn: async () => true });
        expect(await creds.headerFor('dev.azure.com')).toBe('Authorization: Bearer tok');
        expect(await creds.headerFor('github.com')).toBeUndefined();
        expect(await creds.headerFor('git.example.test')).toBeUndefined();
    });

    it('reports sign-in state per host and caches it for a minute', async () => {
        let t = 0;
        const gh = vi.fn(async () => false);
        const creds = createSandboxGitCredentials({
            dataDir: '/tmp/x',
            adoToken: async () => { throw new Error('az login needed'); },
            ghSignedIn: gh,
            now: () => t,
        });
        expect(await creds.check('dev.azure.com')).toEqual({ host: 'dev.azure.com', ok: false, how: 'az' });
        expect(await creds.check('github.com')).toEqual({ host: 'github.com', ok: false, how: 'gh' });
        expect(await creds.check('gitlab.example.test')).toEqual({ host: 'gitlab.example.test', ok: true, how: 'git' });
        await creds.check('github.com');
        expect(gh).toHaveBeenCalledTimes(1);
        t = 61_000;
        await creds.check('github.com');
        expect(gh).toHaveBeenCalledTimes(2);
    });
});
