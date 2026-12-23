/**
 * Last step of the serve loop's prebuild: verify the stage holds, or the package
 * already has, every binary the server needs, and that coc-server runs on this
 * machine (`--help` answers), so the old server is never stopped for a
 * coc-server that cannot start. Exit 1 names what is missing or broken.
 * Usage: node check-staged.mjs [stage-dir]
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { cocServerBinaryName } from './build-coc-server.mjs';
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
const serverName = cocServerBinaryName(process.platform, process.arch);
const server = [path.join(stage, serverName), path.join(root, serverName)].find(file => fs.existsSync(file));
const ran = spawnSync(server, ['--help'], { encoding: 'utf8', timeout: 30_000 });
if (ran.status !== 0) {
    const why = ran.error ? ran.error.message : ran.signal ? `signal ${ran.signal}` : `exit ${ran.status}: ${(ran.stderr || '').trim().split('\n')[0]}`;
    console.error(`native prebuild check FAILED: ${server} does not run on this machine (${why})`);
    process.exit(1);
}
console.log(
    `native prebuild verified: all ${expected.length} expected binaries are ready. ` +
        `Staged: ${staged.join(', ') || 'none'}. Already current: ${current.join(', ') || 'none'}.`,
);
