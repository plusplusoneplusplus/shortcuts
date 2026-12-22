/**
 * Compile CoC's SDK addon, `coc-native-sdks.<platform>-<arch>[-abi].node`.
 *
 * The addon is the crate in `sdks/addon/`: it links the auth-sdk and
 * messaging-sdk N-API bindings (submodules under `sdks/`). It is a Cargo
 * workspace of its own, built apart from `rust/` so CI can cache it on the SDK
 * sources alone. The TypeScript wrappers and their committed bindings live in
 * the SDK repos, so this build writes no TypeScript.
 *
 * `npm run build:native` runs this after `build-native.mjs`;
 * `npm run build:native:sdks` runs it alone. COC_NATIVE_PROFILE=debug and
 * CARGO_BUILD_TARGET work as for the main addon.
 *
 * No hashbang, for the reason given in `build-native.mjs`.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { outputDir } from './output-dir.mjs';
import { buildStep, napiCli, nativeTriple } from './build-native.mjs';
import { ensureSubmodule } from './submodules.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The crate that links the SDKs' bindings. */
export const SDKS_ADDON_DIR = path.join('sdks', 'addon');

/** File name the loader looks for. */
export function sdksBinaryName(platform = process.platform, arch = process.arch) {
    return `coc-native-sdks.${nativeTriple(platform, arch)}.node`;
}

export function buildArgs({ profile, target, dts, outDir = '.' }) {
    const args = [
        'build',
        '--manifest-path',
        path.join(SDKS_ADDON_DIR, 'Cargo.toml'),
        // The package's own napi config names the main addon; this one names
        // coc-native-sdks.
        '--config-path',
        path.join(SDKS_ADDON_DIR, 'napi.json'),
        '--output-dir',
        outDir,
        '--platform',
        '--no-js',
        '--dts',
        dts,
    ];
    if (profile === 'release') args.push('--release');
    if (target) args.push('--target', target);
    return args;
}

export function buildNativeSdks(options = {}) {
    const root = options.packageRoot ?? packageRoot;
    const run = options.run ?? execFileSync;
    const logger = options.logger ?? console;
    const profile = process.env.COC_NATIVE_PROFILE === 'debug' ? 'debug' : 'release';
    const target = process.env.CARGO_BUILD_TARGET;
    const dts = `.napi-sdks-dts-${process.pid}.d.ts`;
    const out = outputDir(root);
    const destination = path.join(out, sdksBinaryName());

    // The addon links both SDKs' bindings crates (`node/` in each submodule).
    const ensure = options.ensureSubmodule ?? ensureSubmodule;
    for (const sdk of ['auth-sdk', 'messaging-sdk']) {
        ensure(root, path.join('sdks', sdk), { marker: path.join('node', 'Cargo.toml'), logger });
    }
    try {
        buildStep('sdks addon', () => run(process.execPath, [napiCli(), ...buildArgs({ profile, target, dts, outDir: out === root ? '.' : out })], { cwd: root, stdio: 'inherit' }));
        if (!fs.existsSync(destination)) {
            throw new Error(`napi build did not produce ${path.relative(root, destination)}`);
        }
    } finally {
        for (const byproduct of ['index.js', dts]) fs.rmSync(path.join(out, byproduct), { force: true });
    }
    logger.log(`native addon: built ${path.relative(root, destination)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    buildNativeSdks();
}
