/**
 * Where the native build writes its binaries.
 *
 * Normally the package root, which is where the loader looks. The serve loop's
 * live prebuild sets COC_NATIVE_STAGE_DIR so a running server never sees a new
 * binary: everything is built into the stage first, and `publishStaged` moves
 * the files into the package root only after the old server has stopped.
 */
import fs from 'node:fs';
import path from 'node:path';

export function outputDir(root) {
    const stage = process.env.COC_NATIVE_STAGE_DIR;
    if (!stage) return root;
    const resolved = path.resolve(root, stage);
    fs.mkdirSync(resolved, { recursive: true });
    return resolved;
}

/** Written by the serve loop once a staged build finished; a stage without it is discarded. */
export const COMPLETE_MARKER = '.complete';

/** Move every staged file into `root` (rename: atomic, keeps the build mtime), then drop the stage. */
export function publishStaged(stage, root) {
    if (!fs.existsSync(stage)) return [];
    const moved = [];
    const complete = fs.existsSync(path.join(stage, COMPLETE_MARKER));
    for (const entry of fs.readdirSync(stage, { withFileTypes: true })) {
        if (!complete || !entry.isFile() || entry.name.startsWith('.')) continue;
        fs.renameSync(path.join(stage, entry.name), path.join(root, entry.name));
        moved.push(entry.name);
    }
    fs.rmSync(stage, { recursive: true, force: true });
    return moved;
}

/**
 * After a staged build: every expected binary must be in the stage (rebuilt) or
 * already current in `root` (ensure:native had nothing to do for it). Anything
 * else means the build did not finish its job and nobody may restart on it.
 */
export function checkStaged(stage, root, expected) {
    const staged = [];
    const current = [];
    const missing = [];
    for (const name of expected) {
        if (fs.existsSync(path.join(stage, name))) staged.push(name);
        else if (fs.existsSync(path.join(root, name))) current.push(name);
        else missing.push(name);
    }
    return { staged, current, missing };
}
