/**
 * Compile `coc-server`, the Rust front of the CoC server (`rust/server/`), and
 * place it next to the addon as `coc-server.<triple>[.exe]`, the name the
 * resolver (`src/coc-server.ts`) and release staging use. Part of
 * `npm run build:native`, like the symbols language server; stands alone as
 * `npm run build:coc-server`.
 *
 * No hashbang on purpose — see `build-symbols-lsp.mjs`.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { nativeTriple } from './build-native.mjs';
import { binaryBuildDefaults, buildRustBinary } from './build-symbols-lsp.mjs';

export const CRATE = 'coc-server';

/** Name the resolver looks for. Must agree with `src/coc-server.ts`. */
export function cocServerBinaryName(platform = process.platform, arch = process.arch) {
    const suffix = platform === 'win32' ? '.exe' : '';
    return `${CRATE}.${nativeTriple(platform, arch)}${suffix}`;
}

/** Build the front and copy it next to the addon. Returns the destination. */
export function buildCocServer(options = {}) {
    return buildRustBinary({
        crate: CRATE, name: cocServerBinaryName(), label: 'coc-server', ...binaryBuildDefaults(options),
    });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    buildCocServer();
}
