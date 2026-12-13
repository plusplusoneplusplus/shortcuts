import { describe, it, expect, vi } from 'vitest';
import { createSandboxPullRequestStateReader } from '../../../src/server/sandboxes/sandbox-pr-state';

describe('createSandboxPullRequestStateReader', () => {
    it('reads a GitHub or ADO PR by its parsed identity', async () => {
        const fetchStatus = vi.fn(async () => ({ status: 'merged' as const, title: 't', url: 'u' }));
        const read = createSandboxPullRequestStateReader({ dataDir: '/unused', fetchStatus });
        expect(await read('https://github.com/acme/app/pull/12')).toBe('merged');
        expect(fetchStatus).toHaveBeenCalledWith(expect.objectContaining({ provider: 'github', repoPath: 'acme/app', number: 12 }));
        await read('https://dev.azure.com/org/proj/_git/repo/pullrequest/5');
        expect(fetchStatus).toHaveBeenLastCalledWith(expect.objectContaining({ provider: 'ado', number: 5 }));
    });

    it('rejects URLs that are not pull requests', async () => {
        const read = createSandboxPullRequestStateReader({ dataDir: '/unused', fetchStatus: vi.fn() });
        await expect(read('https://example.com/x')).rejects.toThrow('Not a supported pull request URL');
    });
});
