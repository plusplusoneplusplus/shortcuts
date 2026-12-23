import { beforeEach, describe, expect, it, vi } from 'vitest';

const git = vi.hoisted(() => ({ clone: vi.fn() }));
vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => ({
    ...(await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>()),
    execGitAsync: git.clone,
}));

import { GitHubRateLimitError } from '@plusplusoneplusplus/coc-native';
import { cloneInto } from '../../src/server/git/git-clone';

describe('clone rate limits', () => {
    beforeEach(() => { git.clone.mockReset(); });

    it.each(['API rate limit exceeded for user ID 12345', 'The requested URL returned error: 429'])('sanitizes clone error %s', async message => {
        git.clone.mockRejectedValue(new Error(message));
        const error = await cloneInto({ url: 'https://github.com/example/repo.git', parentDir: '/tmp' }).catch(err => err);
        expect(error).toBeInstanceOf(GitHubRateLimitError);
        expect(error.message).not.toContain('12345');
        expect(git.clone).toHaveBeenCalledOnce();
    });
});
