/**
 * Branch names and base refs for worktrees CoC makes, in sandboxes and in
 * Work Item / Ralph worktrees alike.
 */

import { createHash } from 'crypto';

/** Max branch-slug length so branch names stay reasonable. */
const MAX_SLUG_LENGTH = 40;
/** Maximum accepted length for a base ref string. */
const MAX_BASE_REF_LENGTH = 255;

/**
 * Turn arbitrary text into a safe Git branch path component: lowercase,
 * non-alphanumerics collapsed to `-`, trimmed, length-capped. Falls back to
 * `run` when nothing usable remains.
 */
export function slugifyBranchComponent(input: string | undefined): string {
    const s = (input ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, MAX_SLUG_LENGTH)
        .replace(/-+$/g, '');
    return s.length > 0 ? s : 'run';
}

/** The dedicated branch name `coc/<slug>-<8hex>`; the hex comes from `id`, so it is stable across retries. */
export function buildWorktreeBranch(slug: string | undefined, id: string): string {
    return `coc/${slugifyBranchComponent(slug)}-${createHash('sha1').update(id).digest('hex').slice(0, 8)}`;
}

/**
 * Why `value` (already trimmed) can never be a single safe Git revision, as
 * `baseRef must ...`, or undefined when it looks plausible. Whether it
 * resolves is checked against Git later.
 */
export function baseRefError(value: string): string | undefined {
    if (value.length > MAX_BASE_REF_LENGTH) {return `baseRef must be at most ${MAX_BASE_REF_LENGTH} characters`;}
    // Avoid a ref being interpreted as a git flag.
    if (value.startsWith('-')) {return 'baseRef must not start with "-"';}
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code <= 0x20 || code === 0x7f) {return 'baseRef must not contain whitespace or control characters';}
    }
    // ".." is range syntax, not a single revision.
    if (value.includes('..')) {return 'baseRef must not contain ".."';}
    return undefined;
}
