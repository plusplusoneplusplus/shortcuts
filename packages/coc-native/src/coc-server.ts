/**
 * Resolves `coc-server`, the Rust front of the CoC server (`rust/server/`),
 * from disk: `COC_SERVER_BIN`, then the locally built `coc-server.<triple>`
 * next to this package (`npm run build:native`), then the release copy under
 * `prebuilt/<triple>/`. Inside a packaged app the candidates point into
 * `app.asar.unpacked`, the only copy that can be executed.
 *
 * A missing binary is not an error: callers start the Node server directly.
 */

import * as fs from 'fs';
import * as path from 'path';

import { nativeTriple } from './loader';
import { packageRootFrom } from './package-root';
import { asarUnpackedPath } from './symbols-lsp';

const PACKAGE_ROOT = packageRootFrom(__dirname);

/** Executable name for a platform/arch, triple-qualified like the addon. */
export function cocServerBinaryName(platform: string = process.platform, arch: string = process.arch): string {
    return `coc-server.${nativeTriple(platform, arch)}${platform === 'win32' ? '.exe' : ''}`;
}

/** Every path {@link findCocServerBinary} tries, in order (without the override). */
export function cocServerBinaryCandidates(
    packageRoot: string = PACKAGE_ROOT,
    platform: string = process.platform,
    arch: string = process.arch,
): string[] {
    const root = asarUnpackedPath(packageRoot);
    const name = cocServerBinaryName(platform, arch);
    return [path.join(root, name), path.join(root, 'prebuilt', nativeTriple(platform, arch), name)];
}

/** The first candidate that is a file (`COC_SERVER_BIN` alone when set), or undefined. */
export function findCocServerBinary(
    env: NodeJS.ProcessEnv = process.env,
    candidates: readonly string[] = cocServerBinaryCandidates(),
): string | undefined {
    const override = env.COC_SERVER_BIN?.trim();
    for (const candidate of override ? [override] : candidates) {
        try {
            if (fs.statSync(candidate).isFile()) {return candidate;}
        } catch {
            // Not there: try the next one.
        }
    }
    return undefined;
}
