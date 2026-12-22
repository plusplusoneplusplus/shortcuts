/**
 * Last step of the serve loop's prebuild: verify the stage holds, or the package
 * already has, every binary the server needs. Exit 1 names what is missing.
 * Usage: node check-staged.mjs [stage-dir]
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { builtBinaryPaths, sdksBinaryPath } from './ensure-native.mjs';
import { checkStaged } from './output-dir.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stage = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, '.native-stage');
const expected = [...builtBinaryPaths(root), sdksBinaryPath(root)].map(file => path.basename(file));
const { staged, current, missing } = checkStaged(stage, root, expected);

if (missing.length > 0) {
    console.error(`native prebuild check FAILED: not built and not staged: ${missing.join(', ')}`);
    process.exit(1);
}
console.log(
    `native prebuild verified: all ${expected.length} expected binaries are ready. ` +
        `Staged: ${staged.join(', ') || 'none'}. Already current: ${current.join(', ') || 'none'}.`,
);
