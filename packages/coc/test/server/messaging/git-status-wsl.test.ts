import { afterEach, describe, expect, it, vi } from 'vitest';
import { runRepoGit } from '@plusplusoneplusplus/coc-native';
import { readMessagingGitStatus } from '../../../src/server/messaging/git-status';

vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>(),
    runRepoGit: vi.fn(),
}));

afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

// The host/WSL route is chosen in Rust (`forge_git::repo`, tested there with a
// recording spawner); this checks the commands, the options and the parsing.
describe('messaging Git status reads', () => {
    it('reads both porcelain formats without safe.directory writes and parses them natively', async () => {
        const root = String.raw`\\wsl$\Fixture\repo`;
        vi.mocked(runRepoGit)
            .mockResolvedValueOnce('# branch.oid abc\n# branch.head main\n# branch.upstream origin/main\n# branch.ab +8 -2\n')
            .mockResolvedValueOnce('MM both.txt\n?? new.txt\n');
        const status = await readMessagingGitStatus(root);
        expect(status.branch).toMatchObject({ branch: 'main', trackingBranch: 'origin/main', ahead: 8, behind: 2 });
        expect(status.trackingAvailable).toBe(true);
        expect(status.entries.map(entry => entry.stage)).toEqual(['staged', 'unstaged', 'untracked']);
        const options = { timeout: 15_000, maxBuffer: 50 * 1024 * 1024, safeDirectory: false };
        expect(vi.mocked(runRepoGit).mock.calls).toEqual([
            [['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--untracked-files=all'], root, options],
            [['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'], root, options],
        ]);
    });

    it('propagates read failures instead of returning clean status', async () => {
        vi.mocked(runRepoGit).mockRejectedValueOnce(new Error('read failed'));
        await expect(readMessagingGitStatus('repo')).rejects.toThrow('read failed');
    });
});
