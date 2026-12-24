import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { gitInfoCache } from '../../src/server/git/git-info-cache';
import { invalidateGitStatus } from '../../src/server/git/repo-git-status';
import { readRepoGitSummaries } from '../../src/server/workspaces/repo-git-summary';
import { startWorkspaceGitInfoRefresh } from '../../src/server/workspaces/workspace-ops';

const native = vi.hoisted(() => ({ owner: 'server', call: vi.fn() }));
vi.mock('@plusplusoneplusplus/coc-native', async original => ({
    ...await original<object>(),
    storeOwner: () => native.owner,
    internalChannel: () => ({ call: native.call }),
}));

describe('the git status of repo lists', () => {
    const invalidate = vi.spyOn(gitInfoCache, 'invalidate').mockReturnValue();
    const read = vi.spyOn(gitInfoCache, 'getOrFetchWithOutcome');
    const start = vi.spyOn(gitInfoCache, 'start').mockReturnValue();

    beforeEach(() => { native.owner = 'server'; native.call.mockReset().mockResolvedValue(null); });
    afterEach(() => { vi.clearAllMocks(); });

    it('is coc-server\'s when it keeps it', async () => {
        native.call.mockResolvedValue({ a: { isGitRepo: true, branch: 'main', ahead: 2 }, b: { error: true } });
        const status = await readRepoGitSummaries(['a', 'b'], { refresh: true });
        expect(native.call).toHaveBeenCalledWith('git_status', 'read', { ids: ['a', 'b'], refresh: true });
        expect(status.get('a')).toMatchObject({ isGitRepo: true, branch: 'main', ahead: 2, dirty: false });
        expect(status.get('b')).toMatchObject({ error: true });
        invalidateGitStatus('a');
        expect(native.call).toHaveBeenLastCalledWith('git_status', 'invalidate', { repoId: 'a' });
        startWorkspaceGitInfoRefresh({} as ProcessStore, () => []);
        for (const kept of [invalidate, read, start]) {expect(kept).not.toHaveBeenCalled();}
    });

    it('is an error when coc-server fails, never read here instead', async () => {
        native.call.mockRejectedValue(new Error('no answer'));
        await expect(readRepoGitSummaries(['a'])).rejects.toThrow('no answer');
        invalidateGitStatus('a');
        await Promise.resolve();
        expect(read).not.toHaveBeenCalled();
        expect(invalidate).not.toHaveBeenCalled();
    });

    it('is kept here by default', () => {
        native.owner = 'node';
        invalidateGitStatus('a');
        startWorkspaceGitInfoRefresh({} as ProcessStore, () => []);
        expect(invalidate).toHaveBeenCalledWith('a');
        expect(start).toHaveBeenCalledOnce();
        expect(native.call).not.toHaveBeenCalled();
    });
});
