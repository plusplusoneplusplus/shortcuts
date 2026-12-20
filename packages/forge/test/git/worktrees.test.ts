import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveWorkspaceExecutionContext } from '@plusplusoneplusplus/coc-core/platform';
import { addWorktree, removeWorktree, updateSubmodules, SUBMODULE_TIMEOUT, WORKTREE_TIMEOUT } from '../../src/git/worktrees';

vi.mock('@plusplusoneplusplus/coc-core/platform', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-core/platform')>();
    return {
        ...actual,
        resolveWorkspaceExecutionContext: vi.fn(),
        translatePathForExecution: vi.fn((filePath: string) => `/mnt/c${filePath}`),
    };
});

const repo = '/repo';
const run = vi.fn();

beforeEach(() => {
    vi.clearAllMocks();
    run.mockResolvedValue('');
    vi.mocked(resolveWorkspaceExecutionContext).mockReturnValue({ kind: 'windows', workingDirectory: repo });
});

describe('addWorktree', () => {
    it('creates a new branch from the base with the long timeout', async () => {
        await addWorktree(repo, { path: '/wt/one', branch: 'topic', base: 'abc123' }, run);
        expect(run).toHaveBeenCalledWith(['worktree', 'add', '-b', 'topic', '/wt/one', 'abc123'], repo, { timeout: WORKTREE_TIMEOUT });
    });

    it('creates a detached worktree', async () => {
        await addWorktree(repo, { path: '/wt/ro', base: 'abc123', detach: true }, run);
        expect(run).toHaveBeenCalledWith(['worktree', 'add', '--detach', '/wt/ro', 'abc123'], repo, { timeout: WORKTREE_TIMEOUT });
    });

    it('gives git inside WSL a translated target path', async () => {
        vi.mocked(resolveWorkspaceExecutionContext).mockReturnValue({ kind: 'wsl', distro: 'Ubuntu', linuxWorkingDirectory: repo, originalWorkingDirectory: repo });
        await addWorktree(repo, { path: '/wt/one', branch: 'topic', base: 'main' }, run);
        expect(run.mock.calls[0][0]).toEqual(['worktree', 'add', '-b', 'topic', '/mnt/c/wt/one', 'main']);
    });

    it('passes a git failure to the caller', async () => {
        run.mockRejectedValue(new Error('git worktree add failed: already exists'));
        await expect(addWorktree(repo, { path: '/wt/one', branch: 'topic', base: 'main' }, run)).rejects.toThrow('already exists');
    });
});

describe('removeWorktree', () => {
    it('removes without force by default, so git refuses a dirty worktree', async () => {
        await removeWorktree(repo, '/wt/one', {}, run);
        expect(run).toHaveBeenCalledWith(['worktree', 'remove', '/wt/one'], repo, { timeout: WORKTREE_TIMEOUT });
    });

    it('forces removal when asked', async () => {
        await removeWorktree(repo, '/wt/one', { force: true }, run);
        expect(run).toHaveBeenCalledWith(['worktree', 'remove', '--force', '/wt/one'], repo, { timeout: WORKTREE_TIMEOUT });
    });

    it('translates the path for a WSL repository', async () => {
        vi.mocked(resolveWorkspaceExecutionContext).mockReturnValue({ kind: 'wsl', distro: 'Ubuntu', linuxWorkingDirectory: repo, originalWorkingDirectory: repo });
        await removeWorktree(repo, '/wt/one', { force: true }, run);
        expect(run.mock.calls[0][0]).toEqual(['worktree', 'remove', '--force', '/mnt/c/wt/one']);
    });
});

describe('updateSubmodules', () => {
    let checkout: string;

    beforeEach(() => {
        checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-submodules-'));
    });

    afterEach(() => {
        fs.rmSync(checkout, { recursive: true, force: true });
    });

    it('does nothing in a checkout without .gitmodules', async () => {
        expect(await updateSubmodules(checkout, run)).toEqual({ ran: false });
        expect(run).not.toHaveBeenCalled();
    });

    it('inits submodules recursively in the checkout, with its own timeout', async () => {
        fs.writeFileSync(path.join(checkout, '.gitmodules'), '');
        expect(await updateSubmodules(checkout, run)).toEqual({ ran: true });
        expect(run).toHaveBeenCalledWith(['submodule', 'update', '--init', '--recursive'], checkout, { timeout: SUBMODULE_TIMEOUT });
    });

    it('returns a git failure instead of throwing', async () => {
        fs.writeFileSync(path.join(checkout, '.gitmodules'), '');
        run.mockRejectedValue(new Error('could not read Username'));
        expect(await updateSubmodules(checkout, run)).toEqual({ ran: true, error: 'could not read Username' });
    });

    it('skips git when already cancelled', async () => {
        fs.writeFileSync(path.join(checkout, '.gitmodules'), '');
        const controller = new AbortController();
        controller.abort();
        expect(await updateSubmodules(checkout, run, { signal: controller.signal })).toEqual({ ran: false, error: 'cancelled' });
        expect(run).not.toHaveBeenCalled();
    });
});
