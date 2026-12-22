/**
 * The native builds read crates from submodules under `sdks/`. A clone without
 * `--recurse-submodules`, or a pull that adds a submodule, leaves them empty;
 * `ensureSubmodule` checks them out before cargo runs, or says how to.
 */

import { execFileSync } from 'child_process';
import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// @ts-expect-error — a .mjs build script with no type declarations.
import { SUBMODULE_HINT, ensureSubmodule } from '../scripts/submodules.mjs';
// @ts-expect-error — a .mjs build script with no type declarations.
import { buildNativeSdks, sdksBinaryName } from '../scripts/build-native-sdks.mjs';

const quiet = { log: () => {} };
const dirs: string[] = [];
function tempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-submodule-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('ensureSubmodule', () => {
    it('does nothing when the submodule is checked out', () => {
        const root = tempDir();
        fs.mkdirSync(path.join(root, 'sdks', 'skiff'), { recursive: true });
        fs.writeFileSync(path.join(root, 'sdks', 'skiff', 'Cargo.toml'), '');
        const run = vi.fn();
        ensureSubmodule(root, path.join('sdks', 'skiff'), { run, logger: quiet });
        expect(run).not.toHaveBeenCalled();
    });

    it('checks out a missing submodule at its pinned commit', () => {
        const root = tempDir();
        const run = vi.fn((_cmd: string, _args: string[], options: { cwd: string }) => {
            fs.mkdirSync(path.join(options.cwd, 'sdks', 'skiff'), { recursive: true });
            fs.writeFileSync(path.join(options.cwd, 'sdks', 'skiff', 'Cargo.toml'), '');
        });
        ensureSubmodule(root, path.join('sdks', 'skiff'), { run, logger: quiet });
        expect(run).toHaveBeenCalledWith('git', ['submodule', 'update', '--init', '--recursive', '--', path.join('sdks', 'skiff')],
            expect.objectContaining({ cwd: root }));
    });

    it('names the command to run when git fails', () => {
        const root = tempDir();
        const run = vi.fn(() => { throw new Error('not a git repository'); });
        expect(() => ensureSubmodule(root, path.join('sdks', 'skiff'), { run, logger: quiet }))
            .toThrow(new RegExp(`not a git repository.*${SUBMODULE_HINT.replace(/-/g, '\\-')}`));
    });

    it('names the command to run when the checkout still lacks the file', () => {
        const root = tempDir();
        expect(() => ensureSubmodule(root, path.join('sdks', 'auth-sdk'), { marker: path.join('node', 'Cargo.toml'), run: vi.fn(), logger: quiet }))
            .toThrow(/still missing .*node.*Cargo\.toml.*git submodule update --init --recursive/);
    });

    it('initializes a submodule a clone left empty, with real git', () => {
        const base = tempDir();
        const git = (cwd: string, ...args: string[]) => execFileSync('git',
            ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'protocol.file.allow=always', '-c', 'init.defaultBranch=main', ...args],
            { cwd, stdio: 'pipe' });
        const sdk = path.join(base, 'sdk');
        fs.mkdirSync(sdk);
        git(sdk, 'init', '-q');
        fs.writeFileSync(path.join(sdk, 'Cargo.toml'), '[package]\n');
        git(sdk, 'add', '.');
        git(sdk, 'commit', '-qm', 'sdk');
        const upstream = path.join(base, 'upstream');
        fs.mkdirSync(path.join(upstream, 'pkg'), { recursive: true });
        git(upstream, 'init', '-q');
        git(upstream, 'submodule', '-q', 'add', sdk, path.join('pkg', 'sdks', 'sdk'));
        git(upstream, 'commit', '-qm', 'add submodule');
        const clone = path.join(base, 'clone');
        git(base, 'clone', '-q', upstream, clone);
        const pkg = path.join(clone, 'pkg');
        expect(fs.existsSync(path.join(pkg, 'sdks', 'sdk', 'Cargo.toml'))).toBe(false);

        // Submodule clones from a local path need file protocol allowed.
        const run = (cmd: string, args: string[], options: object) =>
            execFileSync(cmd, ['-c', 'protocol.file.allow=always', ...args], { ...options, stdio: 'pipe' });
        ensureSubmodule(pkg, path.join('sdks', 'sdk'), { run, logger: quiet });
        expect(fs.existsSync(path.join(pkg, 'sdks', 'sdk', 'Cargo.toml'))).toBe(true);
    });
});

describe('build-native-sdks', () => {
    it('ensures both SDK submodules before building', () => {
        const root = tempDir();
        const ensure = vi.fn();
        const run = vi.fn(() => { throw new Error('stop after the checks'); });
        expect(() => buildNativeSdks({ packageRoot: root, run, ensureSubmodule: ensure, logger: quiet })).toThrow('stop after the checks');
        expect(ensure.mock.calls.map(([, dir, options]) => [dir, options.marker])).toEqual([
            [path.join('sdks', 'auth-sdk'), path.join('node', 'Cargo.toml')],
            [path.join('sdks', 'messaging-sdk'), path.join('node', 'Cargo.toml')],
        ]);
    });

    it('leaves no scratch file in the stage', () => {
        const root = tempDir();
        const stage = path.join(root, '.native-stage');
        vi.stubEnv('COC_NATIVE_STAGE_DIR', stage);
        const run = vi.fn((_command: string, args: string[]) => {
            const out = path.resolve(root, args[args.indexOf('--output-dir') + 1]);
            fs.writeFileSync(path.join(out, sdksBinaryName()), 'synthetic addon');
            fs.writeFileSync(path.join(out, args[args.indexOf('--dts') + 1]), 'declarations');
        });
        buildNativeSdks({ packageRoot: root, run, ensureSubmodule: vi.fn(), logger: quiet });
        expect(fs.readdirSync(stage)).toEqual([sdksBinaryName()]);
        vi.unstubAllEnvs();
    });
});
