import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invalidateGitStatus } from '../../src/server/git/repo-git-status';

const native = vi.hoisted(() => ({ owner: 'server', call: vi.fn() }));
vi.mock('@plusplusoneplusplus/coc-native', async original => ({
    ...await original<object>(),
    storeOwner: () => native.owner,
    internalChannel: () => ({ call: native.call }),
}));

describe('the git status of repo lists', () => {
    beforeEach(() => {
        native.owner = 'server';
        native.call.mockReset().mockResolvedValue(null);
    });

    it('is read again by coc-server after a change', async () => {
        invalidateGitStatus('a');
        expect(native.call).toHaveBeenCalledExactlyOnceWith('git_status', 'invalidate', { repoId: 'a' });
        native.call.mockRejectedValue(new Error('no answer'));
        invalidateGitStatus('a');
        await Promise.resolve();
    });

    it('is not told of changes without coc-server', () => {
        native.owner = 'node';
        invalidateGitStatus('a');
        expect(native.call).not.toHaveBeenCalled();
    });
});
