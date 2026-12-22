import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { outputDir } from './output-dir.mjs';
import { ensureSubmodule } from './submodules.mjs';
import { replaceBinary } from './replace-binary.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGET_ARCH = { 'aarch64-apple-darwin': 'arm64', 'x86_64-apple-darwin': 'x64' };

/** Name the resolver looks for. Must agree with `src/wkwebview.ts`. */
export function wkWebViewBinaryName(arch = process.arch) {
    return `skiff.darwin-${arch}`;
}

export function supportsWkWebView(platform = process.platform, arch = process.arch) {
    return platform === 'darwin' && (arch === 'arm64' || arch === 'x64');
}

export function buildWkWebView({ profile = 'release', target = process.env.CARGO_BUILD_TARGET } = {}) {
    if (!supportsWkWebView() || (target && !TARGET_ARCH[target])) return;
    ensureSubmodule(packageRoot, path.join('sdks', 'skiff'));
    // skiff lives in its own repo (submodule sdks/skiff) with its own lockfile;
    // it builds into rust/target so CI's cached debug helper path stays put.
    const args = ['build', '--locked', '--manifest-path', path.join('sdks', 'skiff', 'Cargo.toml'),
        '--target-dir', path.join('rust', 'target')];
    if (profile === 'release') args.push('--release');
    if (target) args.push('--target', target);
    execFileSync('cargo', args, { cwd: packageRoot, stdio: 'inherit' });
    const source = path.join(packageRoot, 'rust', 'target', ...(target ? [target] : []), profile, 'skiff');
    replaceBinary(source, path.join(outputDir(packageRoot), wkWebViewBinaryName(target ? TARGET_ARCH[target] : process.arch)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    buildWkWebView({ profile: process.env.COC_NATIVE_PROFILE === 'debug' ? 'debug' : 'release' });
}
