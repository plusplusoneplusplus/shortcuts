/**
 * The stale check that keeps the daemon's addon in step with `rust/`.
 *
 * Every branch here is a decision the serve loop makes unattended on restart,
 * so they are driven through injected filesystem/cargo/build stubs rather than
 * a real toolchain — the suite has to pass on a machine with no Rust at all.
 */

import * as path from 'path';
import { describe, expect, it } from 'vitest';

// @ts-expect-error — a .mjs build script with no type declarations.
import {
    builtBinaryPaths,
    checkStaleness,
    ensureAllNative,
    ensureNative,
    installRust,
    listRustSources,
    resolveCargo,
    RUST_DIR,
    rustupTarget,
    CORE_SOURCE_DIRS,
    SDKS_DIR,
    sdksBinaryPath,
} from '../scripts/ensure-native.mjs';

const BINARY = '/pkg/coc-native.linux-x64-gnu.node';
const LSP = '/pkg/coc-symbols-lsp.linux-x64-gnu';
const RUST = '/pkg/rust';

const silentLogger = { error() {}, log() {}, warn() {} };

/** A staleness stub, so ensureNative tests state the verdict instead of mtimes. */
const fresh = () => ({ stale: false, reason: 'up to date' });
const stale = () => ({ stale: true, reason: 'rust/core/src/lib.rs is newer than the addon' });

describe('checkStaleness', () => {
    it('is fresh when the binary is newer than every source', () => {
        const result = checkStaleness(BINARY, RUST, {
            exists: () => true,
            mtimeOf: (p: string) => (p === BINARY ? 500 : 100),
            listSources: () => [`${RUST}/core/src/lib.rs`, `${RUST}/Cargo.toml`],
        });

        expect(result.stale).toBe(false);
    });

    it('is stale when the binary is missing', () => {
        const result = checkStaleness(BINARY, RUST, {
            exists: () => false,
            mtimeOf: () => 0,
            listSources: () => [],
        });

        expect(result.stale).toBe(true);
        expect(result.reason).toContain('is not built');
    });

    it('is stale when a Rust source is newer than the binary', () => {
        const result = checkStaleness(BINARY, RUST, {
            exists: () => true,
            mtimeOf: (p: string) => (p === `${RUST}/core/src/lib.rs` ? 900 : 500),
            listSources: () => [`${RUST}/core/src/lib.rs`],
        });

        expect(result.stale).toBe(true);
        expect(result.reason).toContain('lib.rs');
    });

    // The manifests are what a dependency bump touches; a `.rs`-only check
    // would sail past a changed Cargo.lock.
    it.each(['Cargo.toml', 'Cargo.lock'])('is stale when %s is newer than the binary', (manifest) => {
        const result = checkStaleness(BINARY, RUST, {
            exists: () => true,
            mtimeOf: (p: string) => (p.endsWith(manifest) ? 900 : 500),
            listSources: () => [`${RUST}/${manifest}`],
        });

        expect(result.stale).toBe(true);
    });

    // One `build:native` run produces the addon and the stdio language server,
    // so a tree with only one of them current is a half-finished build and has
    // to rebuild — otherwise the fresher artifact hides the missing one forever.
    it('is stale when only the language server is missing', () => {
        const result = checkStaleness([BINARY, LSP], RUST, {
            exists: (p: string) => p !== LSP,
            mtimeOf: () => 500,
            listSources: () => [],
        });

        expect(result.stale).toBe(true);
        expect(result.reason).toContain('coc-symbols-lsp');
    });

    it('compares sources against the oldest of several binaries', () => {
        const result = checkStaleness([BINARY, LSP], RUST, {
            exists: () => true,
            mtimeOf: (p: string) => (p === BINARY ? 900 : p === LSP ? 200 : 500),
            listSources: () => [`${RUST}/core/src/lib.rs`],
        });

        expect(result.stale).toBe(true);
    });

    it('ignores a source that disappears mid-walk', () => {
        const result = checkStaleness(BINARY, RUST, {
            exists: () => true,
            mtimeOf: (p: string) => {
                if (p === `${RUST}/gone.rs`) throw new Error('ENOENT');
                return p === BINARY ? 500 : 100;
            },
            listSources: () => [`${RUST}/gone.rs`, `${RUST}/Cargo.toml`],
        });

        expect(result.stale).toBe(false);
    });

    it.each(['napi/src/lib.rs', 'core/Cargo.toml', 'Cargo.lock'])(
        'rebuilds when the native workspace input %s changes',
        (relative) => {
            const source = path.join(RUST, relative);
            const visited: string[] = [];
            const result = checkStaleness(BINARY, RUST, {
                exists: () => true,
                mtimeOf: (p: string) => p === source ? 900 : 500,
                listSources: (dir: string) => {
                    visited.push(dir);
                    return [source];
                },
            });

            expect(result.stale).toBe(true);
            expect(visited).toEqual([RUST]);
        },
    );

    it('keeps the addon fresh when nested workspace sources are older', () => {
        expect(checkStaleness(BINARY, RUST, {
            exists: () => true,
            mtimeOf: (p: string) => p === BINARY ? 900 : 100,
            listSources: (dir: string) => [path.join(dir, 'Cargo.toml'), path.join(dir, 'teams', 'src', 'session.rs')],
        }).stale).toBe(false);
    });
});

describe('builtBinaryPaths', () => {
    it('gates on every artifact the native build produces', () => {
        const paths = builtBinaryPaths('/pkg').map((p: string) => path.basename(p));
        expect(paths.some((name: string) => name.endsWith('.node'))).toBe(true);
        expect(paths.some((name: string) => name.startsWith('coc-symbols-lsp'))).toBe(true);
        expect(paths.some((name: string) => name.startsWith('coc-server.'))).toBe(true);
    });
});

describe('listRustSources', () => {
    const entry = (name: string, dir = false) => ({ name, isDirectory: () => dir });

    // cargo writes `target/` during the very build this gates, so counting it
    // would leave the tree permanently stale and rebuild on every restart.
    it('skips target/ and other build output', () => {
        const tree: Record<string, Array<{ name: string; isDirectory: () => boolean }>> = {
            [RUST]: [entry('Cargo.toml'), entry('core', true), entry('target', true)],
            [path.join(RUST, 'core')]: [entry('lib.rs')],
            [path.join(RUST, 'target')]: [entry('libcoc.rlib')],
        };

        const found = listRustSources(RUST, { readdir: (d: string) => tree[d] ?? [] });

        expect(found.sort()).toEqual([path.join(RUST, 'Cargo.toml'), path.join(RUST, 'core', 'lib.rs')]);
    });

    it('returns nothing when the tree is unreadable', () => {
        const found = listRustSources(RUST, {
            readdir: () => {
                throw new Error('ENOENT');
            },
        });

        expect(found).toEqual([]);
    });

    it('walks the nested Teams SDK from the single native Rust root', () => {
        const sdk = path.join(RUST, 'teams');
        const tree: Record<string, Array<{ name: string; isDirectory: () => boolean }>> = {
            [RUST]: [entry('Cargo.lock'), entry('teams', true), entry('target', true)],
            [sdk]: [entry('Cargo.toml'), entry('src', true)],
            [path.join(sdk, 'src')]: [entry('session.rs')],
            [path.join(RUST, 'target')]: [entry('generated.rs')],
        };
        const found = listRustSources(RUST, { readdir: (dir: string) => tree[dir] ?? [] });

        expect(found.sort()).toEqual([
            path.join(RUST, 'Cargo.lock'),
            path.join(sdk, 'Cargo.toml'),
            path.join(sdk, 'src', 'session.rs'),
        ].sort());
    });
});

describe('resolveCargo', () => {
    it('prefers cargo on PATH', () => {
        const found = resolveCargo({
            env: { PATH: ['/empty', '/usr/local/bin'].join(path.delimiter) },
            exists: (p: string) => p === path.join('/usr/local/bin', 'cargo'),
            platform: 'linux',
            homedir: () => '/home/me',
        });

        expect(found).toBe(path.join('/usr/local/bin', 'cargo'));
    });

    // The systemd daemon runs with a pinned PATH that omits ~/.cargo/bin.
    it('falls back to ~/.cargo/bin when PATH has no cargo', () => {
        const found = resolveCargo({
            env: { PATH: '/empty' },
            exists: (p: string) => p === path.join('/home/me', '.cargo', 'bin', 'cargo'),
            platform: 'linux',
            homedir: () => '/home/me',
        });

        expect(found).toBe(path.join('/home/me', '.cargo', 'bin', 'cargo'));
    });

    it('honours CARGO_HOME when rediscovering an installed toolchain', () => {
        const found = resolveCargo({
            env: { PATH: '/empty', CARGO_HOME: '/opt/cargo' },
            exists: (p: string) => p === path.join('/opt/cargo', 'bin', 'cargo'),
            platform: 'linux',
            homedir: () => '/home/me',
        });

        expect(found).toBe(path.join('/opt/cargo', 'bin', 'cargo'));
    });

    it('returns null when cargo is nowhere', () => {
        expect(
            resolveCargo({
                env: { PATH: '/empty' },
                exists: () => false,
                platform: 'linux',
                homedir: () => '/home/me',
            }),
        ).toBeNull();
    });

    it('looks for cargo.exe on Windows', () => {
        const found = resolveCargo({
            env: { PATH: 'C:\\tools' },
            exists: (p: string) => p.endsWith('cargo.exe'),
            platform: 'win32',
            homedir: () => 'C:\\Users\\me',
        });

        expect(found).toContain('cargo.exe');
    });
});

describe('installRust', () => {
    it.each([
        ['win32', 'x64', 'x86_64-pc-windows-msvc', 'rustup-init.exe'],
        ['linux', 'x64', 'x86_64-unknown-linux-gnu', 'rustup-init'],
        ['linux', 'arm64', 'aarch64-unknown-linux-gnu', 'rustup-init'],
        ['darwin', 'arm64', 'aarch64-apple-darwin', 'rustup-init'],
    ])('downloads and runs rustup for %s-%s', (platform, arch, target, executable) => {
        const calls: Array<{ command: string; args: string[] }> = [];
        const removed: string[] = [];
        const chmods: Array<{ file: string; mode: number }> = [];
        const status = installRust({
            platform,
            arch,
            tmpdir: '/tmp',
            mkdtemp: () => '/tmp/coc-rustup-test',
            chmod: (file: string, mode: number) => chmods.push({ file, mode }),
            remove: (dir: string) => removed.push(dir),
            readFile: () => `${'a'.repeat(64)}  ${executable}`,
            sha256: () => 'a'.repeat(64),
            run: (command: string, args: string[]) => {
                calls.push({ command, args });
                return 0;
            },
            logger: silentLogger,
        });

        expect(status).toBe(0);
        expect(rustupTarget(platform, arch)).toBe(target);
        expect(calls[0].command).toBe('curl');
        expect(calls[0].args.at(-1)).toBe(
            `https://static.rust-lang.org/rustup/dist/${target}/${executable}`,
        );
        expect(calls[1].args.at(-1)).toBe(
            `https://static.rust-lang.org/rustup/dist/${target}/${executable}.sha256`,
        );
        expect(path.basename(calls[2].command)).toBe(executable);
        expect(calls[2].args).toEqual(['-y', '--profile', 'minimal', '--no-modify-path']);
        expect(chmods).toHaveLength(platform === 'win32' ? 0 : 1);
        expect(removed).toEqual(['/tmp/coc-rustup-test']);
    });

    it('returns the download failure and still removes the temporary directory', () => {
        const removed: string[] = [];
        const status = installRust({
            platform: 'linux',
            arch: 'x64',
            tmpdir: '/tmp',
            mkdtemp: () => '/tmp/coc-rustup-test',
            remove: (dir: string) => removed.push(dir),
            run: () => 22,
            logger: silentLogger,
        });

        expect(status).toBe(22);
        expect(removed).toEqual(['/tmp/coc-rustup-test']);
    });

    it('refuses to execute an installer whose checksum does not match', () => {
        const calls: string[] = [];
        const status = installRust({
            platform: 'linux',
            arch: 'x64',
            tmpdir: '/tmp',
            mkdtemp: () => '/tmp/coc-rustup-test',
            remove: () => {},
            readFile: () => 'a'.repeat(64),
            sha256: () => 'b'.repeat(64),
            run: (command: string) => {
                calls.push(command);
                return 0;
            },
            logger: silentLogger,
        });

        expect(status).toBe(1);
        expect(calls).toEqual(['curl', 'curl']);
    });

    it('does not turn a successful install into a failure when cleanup is blocked', () => {
        const status = installRust({
            platform: 'linux',
            arch: 'x64',
            tmpdir: '/tmp',
            mkdtemp: () => '/tmp/coc-rustup-test',
            chmod: () => {},
            remove: () => {
                throw new Error('EBUSY');
            },
            readFile: () => 'a'.repeat(64),
            sha256: () => 'a'.repeat(64),
            run: () => 0,
            logger: silentLogger,
        });

        expect(status).toBe(0);
    });

    it('rejects an unsupported target without downloading anything', () => {
        let runs = 0;
        const status = installRust({
            platform: 'freebsd',
            arch: 'x64',
            run: () => {
                runs += 1;
                return 0;
            },
            logger: silentLogger,
        });

        expect(status).toBe(1);
        expect(runs).toBe(0);
    });
});

describe('ensureNative', () => {
    /** Collects the calls that matter: did we build, and what did we say? */
    function harness(overrides: Record<string, unknown> = {}) {
        const builds: string[] = [];
        const warnings: string[] = [];
        const errors: string[] = [];
        return {
            builds,
            warnings,
            errors,
            options: {
                binaryPath: BINARY,
                rustDir: RUST,
                exists: () => true,
                checkStale: stale,
                findCargo: () => '/usr/local/bin/cargo',
                installRust: () => 0,
                runBuild: (cargo: string) => {
                    builds.push(cargo);
                    return 0;
                },
                logger: {
                    ...silentLogger,
                    warn: (m: string) => warnings.push(m),
                    error: (m: string) => errors.push(m),
                },
                ...overrides,
            },
        };
    }

    // The hot path: this runs on every single daemon restart.
    it('does nothing when the addon is fresh', () => {
        const h = harness({ checkStale: fresh });

        expect(ensureNative(h.options)).toBe(0);
        expect(h.builds).toEqual([]);
    });

    it('checks the main addon against rust/ and the auth-sdk crate coc-server links', () => {
        let roots: string[] = [];
        const h = harness({
            rustDir: undefined,
            checkStale: (_binary: string, dirs: string[]) => {
                roots = dirs;
                return fresh();
            },
        });

        expect(ensureNative(h.options)).toBe(0);
        expect(roots).toBe(CORE_SOURCE_DIRS);
        expect(roots[0]).toBe(RUST_DIR);
        const sources = roots.flatMap(root => listRustSources(root));
        expect(sources).toContain(path.join(SDKS_DIR, 'auth-sdk', 'src', 'lib.rs'));
        expect(sources.some(file => file.includes('messaging-sdk') || file.includes(path.join('auth-sdk', 'node')))).toBe(false);
        // Each root counts.
        const mtimeOf = (file: string) => (file.includes('auth-sdk') ? 2 : 1);
        expect(checkStaleness(BINARY, roots, { exists: () => true, mtimeOf }).stale).toBe(true);
    });

    it('checks the SDK addon against sdks/, which holds its crate and both SDK submodules', () => {
        expect(path.basename(SDKS_DIR)).toBe('sdks');
        expect(path.dirname(SDKS_DIR)).toBe(path.dirname(RUST_DIR));
        const sources = listRustSources(SDKS_DIR);
        expect(sources).toContain(path.join(SDKS_DIR, 'addon', 'src', 'lib.rs'));
        expect(sources).toContain(path.join(SDKS_DIR, 'messaging-sdk', 'crates', 'teams', 'src', 'session.rs'));
        expect(sources).toContain(path.join(SDKS_DIR, 'auth-sdk', 'node', 'src', 'lib.rs'));
    });

    it('does not even look for cargo when the addon is fresh', () => {
        let cargoLookups = 0;
        const h = harness({
            checkStale: fresh,
            findCargo: () => {
                cargoLookups += 1;
                return '/usr/local/bin/cargo';
            },
        });

        expect(ensureNative(h.options)).toBe(0);
        expect(cargoLookups).toBe(0);
    });

    it('builds when the binary is missing', () => {
        const h = harness({ exists: () => false });

        expect(ensureNative(h.options)).toBe(0);
        expect(h.builds).toEqual(['/usr/local/bin/cargo']);
    });

    it('builds when a source is newer than the binary', () => {
        const h = harness();

        expect(ensureNative(h.options)).toBe(0);
        expect(h.builds).toEqual(['/usr/local/bin/cargo']);
    });

    // A daemon serving a slightly stale addon beats a daemon that is down.
    it('keeps serving the old addon when the build fails', () => {
        const h = harness({ runBuild: () => 101 });

        expect(ensureNative(h.options)).toBe(0);
        expect(h.warnings.join('\n')).toMatch(/failed to build/);
    });

    it('strict mode fails instead of keeping the stale addon', () => {
        const failedBuild = harness({ runBuild: () => 101, strict: true });
        expect(ensureNative(failedBuild.options)).toBe(1);

        const noCargo = harness({ findCargo: () => null, autoInstallRust: false, strict: true });
        expect(ensureNative(noCargo.options)).toBe(1);
    });

    it('keeps all existing artifacts when a rebuild fails with array paths', () => {
        const h = harness({ binaryPath: [BINARY, LSP], runBuild: () => 101 });

        expect(ensureNative(h.options)).toBe(0);
        expect(h.warnings.join('\n')).toContain('exit 101');
        expect(h.warnings.join('\n')).toContain(`${path.basename(BINARY)} / ${path.basename(LSP)}`);
    });

    it('reports missing array artifacts when cargo is unavailable', () => {
        const h = harness({
            binaryPath: [BINARY, LSP],
            exists: () => false,
            findCargo: () => null,
            autoInstallRust: false,
        });

        expect(ensureNative(h.options)).toBe(1);
        expect(h.errors.join('\n')).toContain(`${path.basename(BINARY)} / ${path.basename(LSP)}`);
    });

    it('fails instead of falling back when one array artifact is missing', () => {
        const h = harness({
            binaryPath: [BINARY, LSP],
            exists: (candidate: string) => candidate !== LSP,
            runBuild: () => 101,
        });

        expect(ensureNative(h.options)).toBe(1);
        expect(h.warnings).toEqual([]);
        expect(h.errors.join('\n')).toContain('exit 101');
    });

    // Nothing to fall back on — the server would die on first native use.
    it('fails when the build fails and no binary exists', () => {
        const h = harness({ exists: () => false, runBuild: () => 101 });

        expect(ensureNative(h.options)).toBe(1);
        expect(h.errors.join('\n')).toMatch(/failed to build/);
    });

    it('installs Rust, rediscovers cargo and builds', () => {
        let lookups = 0;
        let installs = 0;
        const h = harness({
            findCargo: () => (++lookups === 1 ? null : '/home/me/.cargo/bin/cargo'),
            installRust: () => {
                installs += 1;
                return 0;
            },
        });

        expect(ensureNative(h.options)).toBe(0);
        expect(installs).toBe(1);
        expect(h.builds).toEqual(['/home/me/.cargo/bin/cargo']);
    });

    it('warns but succeeds when automatic installation fails and a binary exists', () => {
        const h = harness({ findCargo: () => null, installRust: () => 1 });

        expect(ensureNative(h.options)).toBe(0);
        expect(h.builds).toEqual([]);
        expect(h.warnings.join('\n')).toMatch(/Automatic Rust installation/);
    });

    it('keeps an existing binary when the installer throws', () => {
        const h = harness({
            findCargo: () => null,
            installRust: () => {
                throw new Error('EACCES');
            },
        });

        expect(ensureNative(h.options)).toBe(0);
        expect(h.builds).toEqual([]);
        expect(h.errors.join('\n')).toMatch(/EACCES/);
    });

    it('fails when automatic installation fails and no binary exists', () => {
        const h = harness({ exists: () => false, findCargo: () => null, installRust: () => 1 });

        expect(ensureNative(h.options)).toBe(1);
        expect(h.builds).toEqual([]);
        expect(h.errors.join('\n')).toMatch(/rustup\.rs/);
    });

    it('respects the automatic installation opt-out', () => {
        let installs = 0;
        const h = harness({
            exists: () => false,
            findCargo: () => null,
            autoInstallRust: false,
            installRust: () => {
                installs += 1;
                return 0;
            },
        });

        expect(ensureNative(h.options)).toBe(1);
        expect(installs).toBe(0);
        expect(h.errors.join('\n')).toMatch(/COC_NATIVE_AUTO_INSTALL_RUST=0/);
    });
});

describe('ensureAllNative', () => {
    it('ensures the main addon, then the SDK addon against its own sources', () => {
        const calls: Array<Record<string, unknown>> = [];
        const status = ensureAllNative({
            ensureNative: (options: Record<string, unknown>) => {
                calls.push(options);
                return 0;
            },
        });

        expect(status).toBe(0);
        expect(calls).toHaveLength(2);
        expect(calls[0].rustDir).toBeUndefined();
        expect(calls[1].rustDir).toBe(SDKS_DIR);
        expect(calls[1].binaryPath).toEqual([sdksBinaryPath()]);
        expect(path.basename(sdksBinaryPath())).toMatch(/^coc-native-sdks\..+\.node$/);
    });

    it('fails when either addon fails, and still tries the other', () => {
        let calls = 0;
        const status = ensureAllNative({
            ensureNative: () => {
                calls += 1;
                return calls === 1 ? 1 : 0;
            },
        });

        expect(status).toBe(1);
        expect(calls).toBe(2);
    });
});
