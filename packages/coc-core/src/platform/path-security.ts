/**
 * Directory containment check — Node.js only.
 *
 * The comparison runs in Rust (`coc-base`); this passes it the host platform
 * and the default WSL distro known so far.
 */

import { getDefaultWslDistro } from './workspace-execution';
import { nativeWorkspace } from './native';

/**
 * Return true when `target` is equal to or a child of `base`,
 * after resolving both to absolute paths.
 *
 * Use this for directory-traversal security checks.
 */
export function isWithinDirectory(target: string, base: string): boolean {
    return nativeWorkspace().isWithinDirectory(
        target,
        base,
        process.platform === 'win32',
        getDefaultWslDistro() ?? null,
    );
}
