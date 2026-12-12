/**
 * Creating and removing linked worktrees (`git worktree add` / `remove`).
 *
 * Every CoC caller that makes a worktree goes through here, so they share one
 * set of flags, one timeout and one WSL path rule. Checking out a large
 * repository can take minutes, so both commands get a long timeout rather than
 * the 30 s default of {@link execGitAsync}, which would kill a checkout halfway
 * and leave a broken worktree behind.
 */

import { execGitAsync, type ExecGitOptions } from './exec';
import { resolveWorkspaceExecutionContext, translatePathForExecution } from '@plusplusoneplusplus/coc-core/platform';

/** Long enough for a full checkout of a large repository. */
export const WORKTREE_TIMEOUT = 600_000;

/** Runs `git <args>` in `repoRoot`; the same shape as {@link execGitAsync}. */
export type WorktreeGitRunner = (args: string[], repoRoot: string, options?: ExecGitOptions) => Promise<string>;

/** Where the worktree goes and what it starts from: a new branch, or a detached HEAD. */
export type AddWorktreeOptions =
    { path: string; base: string; branch: string; detach?: never }
    | { path: string; base: string; detach: true; branch?: never };

/**
 * A host path as git for `repoRoot` sees it. A repository inside WSL runs git
 * in the distro, so a Windows path has to be translated.
 */
export function worktreeExecutionPath(repoRoot: string, filePath: string): string {
    const context = resolveWorkspaceExecutionContext(repoRoot);
    return context.kind === 'wsl' ? translatePathForExecution(filePath, context) : filePath;
}

/** `git worktree add` at `path` from `base`, on a new `branch` or detached. */
export async function addWorktree(
    repoRoot: string,
    options: AddWorktreeOptions,
    run: WorktreeGitRunner = execGitAsync,
): Promise<void> {
    const target = worktreeExecutionPath(repoRoot, options.path);
    const mode = options.detach ? ['--detach'] : ['-b', options.branch];
    await run(['worktree', 'add', ...mode, target, options.base], repoRoot, { timeout: WORKTREE_TIMEOUT });
}

/**
 * `git worktree remove`. Without `force` git refuses a worktree with
 * uncommitted changes, and that refusal is thrown to the caller.
 */
export async function removeWorktree(
    repoRoot: string,
    worktreePath: string,
    options: { force?: boolean } = {},
    run: WorktreeGitRunner = execGitAsync,
): Promise<void> {
    const target = worktreeExecutionPath(repoRoot, worktreePath);
    const args = ['worktree', 'remove', ...(options.force ? ['--force'] : []), target];
    await run(args, repoRoot, { timeout: WORKTREE_TIMEOUT });
}
