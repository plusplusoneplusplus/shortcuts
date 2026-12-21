/**
 * Branch names and base refs for worktrees CoC makes, in sandboxes and in
 * Work Item / Ralph worktrees alike.
 */

import { sandboxBaseRefError, sandboxBuildWorktreeBranch, sandboxSlugifyBranchComponent } from '@plusplusoneplusplus/coc-native';

/** A safe Git branch path component (Rust-owned): lowercase, collapsed to `-`, capped at 40; `run` when empty. */
export function slugifyBranchComponent(input: string | undefined): string {
    return sandboxSlugifyBranchComponent(input);
}

/** The dedicated branch name `coc/<slug>-<8hex>`; the hex comes from `id`, so it is stable across retries. */
export function buildWorktreeBranch(slug: string | undefined, id: string): string {
    return sandboxBuildWorktreeBranch(slug, id);
}

/**
 * Why `value` (already trimmed) can never be a single safe Git revision, as
 * `baseRef must ...`, or undefined when it looks plausible. Whether it
 * resolves is checked against Git later.
 */
export function baseRefError(value: string): string | undefined {
    return sandboxBaseRefError(value);
}
