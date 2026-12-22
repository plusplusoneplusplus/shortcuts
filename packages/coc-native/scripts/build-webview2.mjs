import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { outputDir } from './output-dir.mjs';
import { ensureSubmodule } from './submodules.mjs';
import { replaceBinary } from './replace-binary.mjs';

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const WEBVIEW2_BINARY_NAME = 'skiff.win32-x64-msvc.exe';

export function supportsWebView2(platform = process.platform, arch = process.arch) {
    return platform === 'win32' && arch === 'x64';
}

export function buildWebView2({ profile = 'release', target = process.env.CARGO_BUILD_TARGET } = {}) {
    if (!supportsWebView2() || (target && target !== 'x86_64-pc-windows-msvc')) return;
    ensureSubmodule(packageRoot, path.join('sdks', 'skiff'));
    // skiff lives in its own repo (submodule sdks/skiff) with its own lockfile;
    // it builds into rust/target so CI's cached debug helper path stays put.
    const args = ['build', '--locked', '--manifest-path', path.join('sdks', 'skiff', 'Cargo.toml'),
        '--target-dir', path.join('rust', 'target')];
    if (profile === 'release') args.push('--release');
    if (target) args.push('--target', target);
    execFileSync('cargo', args, { cwd: packageRoot, stdio: 'inherit' });
    const source = path.join(packageRoot, 'rust', 'target', ...(target ? [target] : []), profile, 'skiff.exe');
    replaceBinary(source, path.join(outputDir(packageRoot), WEBVIEW2_BINARY_NAME));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    buildWebView2({ profile: process.env.COC_NATIVE_PROFILE === 'debug' ? 'debug' : 'release' });
}
