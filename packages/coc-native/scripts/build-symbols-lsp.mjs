/**
 * Compile the `coc-symbols-lsp` stdio language server and place it where the
 * resolver looks.
 *
 * Separate from the addon build for one reason: this is a plain `cargo build`
 * of a bin crate, with no N-API, no `.d.ts` generation and no napi CLI. It runs
 * as part of `npm run build:native` so a single command still produces
 * everything the server needs, and stands alone as `npm run build:symbols-lsp`
 * when only the language server changed.
 *
 * The output is renamed to the triple-qualified name the resolver computes
 * (`coc-symbols-lsp.<triple>[.exe]`), for the same reason the addon is: a
 * release stages six of them side by side, and cargo's own output name is the
 * same on every platform.
 *
 * No hashbang on purpose — same reason as `build-native.mjs`: Vitest inlines a
 * project-local `.mjs` without an esbuild pass and only strips a leading `#!`
 * with an LF-only regex, so on a CRLF checkout it would land inside the module
 * wrapper and the importing suite would die.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { nativeTriple } from './build-native.mjs';
import { outputDir } from './output-dir.mjs';
import { replaceBinary } from './replace-binary.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The crate and its bin target. */
export const CRATE = 'coc-symbols-lsp';

/** Name the resolver looks for. Must agree with `src/symbols-lsp.ts`. */
export function symbolsLspBinaryName(platform = process.platform, arch = process.arch) {
    const suffix = platform === 'win32' ? '.exe' : '';
    return `${CRATE}.${nativeTriple(platform, arch)}${suffix}`;
}

/** Arguments for `cargo build` of a bin crate in the `rust/` workspace. */
/**
 * The workspace's binaries, built by one cargo command. Cargo picks the
 * features of shared crates (coc-native-core, tokio, reqwest, ...) per
 * command, and coc-server asks for more of them than the language server, so
 * two commands compiled coc-native-core and its stack twice (Dec 24 CI: 2.7
 * minutes on Linux, 4.9 on Windows). Built together they compile once, and the
 * second binary's command finds everything fresh.
 */
export const BINARY_CRATES = ['coc-symbols-lsp', 'coc-server'];

export function cargoArgs({ profile, target, crate = CRATE }) {
    const crates = BINARY_CRATES.includes(crate) ? BINARY_CRATES : [crate];
    const args = ['build', '--manifest-path', path.join('rust', 'Cargo.toml'), ...crates.flatMap(name => ['-p', name])];
    if (profile === 'release') args.push('--release');
    if (target) args.push('--target', target);
    return args;
}

/**
 * Where cargo wrote the binary. `--target` adds a triple directory to the path;
 * without it the profile directory sits straight under `target/`.
 */
export function cargoOutputPath({ profile, target, platform = process.platform, crate = CRATE }) {
    const exe = platform === 'win32' ? '.exe' : '';
    return path.join(
        packageRoot,
        'rust',
        'target',
        ...(target ? [target] : []),
        profile,
        `${crate}${exe}`,
    );
}

/**
 * `cargo build` the bin crate `crate` (its bin target has the crate's name)
 * and copy it next to the addon as `name`, executable. Returns the destination.
 * `label` prefixes the log line. Shared by the language server and coc-server.
 */
export function buildRustBinary({ crate, name, label, profile, target, run, logger = console }) {
    run(cargoArgs({ profile, target, crate }));

    const source = cargoOutputPath({ profile, target, crate });
    if (!fs.existsSync(source)) {
        throw new Error(
            `cargo build did not produce ${path.relative(packageRoot, source)}. ` +
                `The bin target name in the crate's Cargo.toml and ${crate} here must agree.`,
        );
    }

    const destination = path.join(outputDir(packageRoot), name);
    replaceBinary(source, destination);

    logger.log(`${label}: built ${path.relative(packageRoot, destination)}`);
    return destination;
}

/** `profile` and `target` defaults every bin build shares, and the cargo runner. */
export function binaryBuildDefaults(options = {}) {
    return {
        profile: options.profile ?? (process.env.COC_NATIVE_PROFILE === 'debug' ? 'debug' : 'release'),
        target: options.target ?? process.env.CARGO_BUILD_TARGET,
        run: options.run ?? ((args) => execFileSync('cargo', args, { cwd: packageRoot, stdio: 'inherit' })),
        logger: options.logger ?? console,
    };
}

/** Build the server and copy it next to the addon. Returns the destination. */
export function buildSymbolsLsp(options = {}) {
    return buildRustBinary({
        crate: CRATE, name: symbolsLspBinaryName(), label: 'symbols lsp', ...binaryBuildDefaults(options),
    });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    buildSymbolsLsp();
}
