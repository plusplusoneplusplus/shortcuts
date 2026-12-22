import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addWorktree, removeWorktree, updateSubmodules, SUBMODULE_TIMEOUT, WORKTREE_TIMEOUT } from '../../src/forge-git-repo';

// Path translation for a WSL repository is Rust's (`forge_git::repo`,
// `execution_path`), tested there; these are host paths, passed through.

const repo = '/repo';
const run = vi.fn();

beforeEach(() => {
    vi.clearAllMocks();
    run.mockResolvedValue('');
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
