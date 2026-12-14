/**
 * The native builds compile crates that live in git submodules under `sdks/`
 * (auth-sdk, messaging-sdk, skiff). A clone made without
 * `--recurse-submodules`, or a pull that adds a new submodule, leaves those
 * directories empty, and cargo then fails with a bare "manifest path does not
 * exist". Before a build reads one, this checks it out at the commit the repo
 * pins (`git submodule update --init`), and if that is impossible fails with
 * the command to run.
 *
 * Only a missing submodule is initialized. One that is checked out at another
 * commit is left alone: that is how SDK changes are tried out locally.
 *
 * No hashbang, for the reason given in `build-native.mjs`.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const SUBMODULE_HINT = 'git submodule update --init --recursive';

/**
 * Make sure the submodule at `dir` (relative to `packageRoot`) is checked out,
 * judged by `marker`, a file inside it the build needs.
 */
export function ensureSubmodule(packageRoot, dir, { marker = 'Cargo.toml', run = execFileSync, logger = console } = {}) {
    const markerPath = path.join(packageRoot, dir, marker);
    if (fs.existsSync(markerPath)) return;
    const shown = path.join(dir, marker);
    logger.log(`native build: ${shown} is missing; checking out the ${dir} submodule`);
    try {
        run('git', ['submodule', 'update', '--init', '--recursive', '--', dir], { cwd: packageRoot, stdio: 'inherit' });
    } catch (error) {
        throw new Error(
            `The ${dir} submodule is not checked out (no ${shown}) and \`git submodule update --init\` failed: ` +
                `${error instanceof Error ? error.message : error}. Run \`${SUBMODULE_HINT}\` from the repository root.`,
        );
    }
    if (!fs.existsSync(markerPath)) {
        throw new Error(
            `The ${dir} submodule is still missing ${shown} after \`git submodule update --init\`. ` +
                `Run \`${SUBMODULE_HINT}\` from the repository root.`,
        );
    }
}
