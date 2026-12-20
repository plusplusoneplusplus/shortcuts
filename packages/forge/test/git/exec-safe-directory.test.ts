import { beforeEach, describe, expect, it, vi } from 'vitest';
import { exec } from 'child_process';
import { ensureGitSafeDirectoryAsync } from '../../src/git/safe-directory';
import { execGitAsync } from '../../src/git/exec';

vi.mock('child_process', () => ({
    execSync: vi.fn(),
    exec: vi.fn(),
    execFileSync: vi.fn(),
}));

vi.mock('../../src/git/safe-directory', () => ({
    ensureGitSafeDirectoryAsync: vi.fn(),
}));

vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>();
    return {
        ...actual,
        getWslExecutablePath: vi.fn().mockReturnValue('C:\\Windows\\System32\\wsl.exe'),
        resolveWorkspaceExecutionContext: vi.fn((workingDirectory?: string) => {
            if (workingDirectory?.startsWith('\\\\wsl$')) {
                return actual.resolveWorkspaceExecutionContext(workingDirectory);
            }
            return { kind: 'windows', workingDirectory };
        })
    };
});

vi.mock('@plusplusoneplusplus/coc-core/platform', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-core/platform')>();
    return {
        ...actual,
        execFileAsync: vi.fn()
    };
});

const mockedExec = vi.mocked(exec);
const mockedEnsureGitSafeDirectoryAsync = vi.mocked(ensureGitSafeDirectoryAsync);

describe('exec safe-directory integration', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('wraps async safe-directory setup failures with the git error contract', async () => {
        const error = new Error('lock failed') as Error & { stderr: string };
        error.stderr = 'fatal: could not lock config file';
        mockedEnsureGitSafeDirectoryAsync.mockRejectedValue(error);

        await expect(execGitAsync(['status'], '/repo')).rejects.toThrow(
            'git status failed: fatal: could not lock config file',
        );
        expect(mockedExec).not.toHaveBeenCalled();
    });
});
