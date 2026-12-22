/**
 * Discovery for presets CoC does not bundle: PATH first, then the toolchain's
 * own install folders, then "not installed" with an install hint.
 */

import { languageServerPreset, toolchainLanguageServerPresets } from '@plusplusoneplusplus/coc-native';
import { describe, it, expect } from 'vitest';
import * as path from 'path';
import { prepareDefinitionForRoot } from '../../../src/server/language-servers/adapters';
import {
    claimsToolchain,
    npmEntryPoint,
    resolveToolchainRuntime,
} from '../../../src/server/language-servers/toolchain-adapter';

const nothingOnPath = () => undefined;

describe('claimsToolchain', () => {
    it('claims every toolchain preset that still points at its own command', () => {
        for (const preset of toolchainLanguageServerPresets()) {
            expect(claimsToolchain(preset)).toBe(true);
        }
    });

    it('leaves a repointed preset and a custom definition alone', () => {
        expect(claimsToolchain({ ...languageServerPreset('go'), command: '/opt/custom/gopls' })).toBe(false);
        expect(claimsToolchain({ ...languageServerPreset('go'), builtIn: false })).toBe(false);
        expect(claimsToolchain({ ...languageServerPreset('go'), id: 'my-go' })).toBe(false);
    });
});

describe('resolveToolchainRuntime', () => {
    it('prefers the executable on PATH', () => {
        const runtime = resolveToolchainRuntime(languageServerPreset('go'), {
            platform: 'linux',
            resolveOnPath: (command) => (command === 'gopls' ? '/usr/bin/gopls' : undefined),
        });
        expect(runtime).toMatchObject({ command: '/usr/bin/gopls', args: [], origin: 'path' });
        expect(runtime.recoveryCommand).toBeUndefined();
    });

    it('finds gopls in GOPATH/bin when PATH lacks it', () => {
        const goBin = path.posix.join('/work/go', 'bin', 'gopls');
        const runtime = resolveToolchainRuntime(languageServerPreset('go'), {
            platform: 'linux',
            env: { GOPATH: '/work/go' },
            homeDir: '/home/someone',
            resolveOnPath: nothingOnPath,
            isExecutable: (candidate) => candidate === goBin,
        });
        expect(runtime).toMatchObject({ command: goBin, origin: 'well-known' });
    });

    it('falls back to ~/go/bin when GOPATH is unset', () => {
        const goBin = path.posix.join('/home/someone', 'go', 'bin', 'gopls');
        const runtime = resolveToolchainRuntime(languageServerPreset('go'), {
            platform: 'linux',
            env: {},
            homeDir: '/home/someone',
            resolveOnPath: nothingOnPath,
            isExecutable: (candidate) => candidate === goBin,
        });
        expect(runtime.command).toBe(goBin);
    });

    it('searches Homebrew folders on macOS', () => {
        const runtime = resolveToolchainRuntime(languageServerPreset('java'), {
            platform: 'darwin',
            env: {},
            homeDir: '/Users/someone',
            resolveOnPath: nothingOnPath,
            isExecutable: (candidate) => candidate === '/opt/homebrew/bin/jdtls',
        });
        expect(runtime).toMatchObject({ command: '/opt/homebrew/bin/jdtls', origin: 'well-known' });
    });

    it('reports a missing server with its install command', () => {
        const runtime = resolveToolchainRuntime(languageServerPreset('go'), {
            platform: 'linux',
            env: {},
            homeDir: '/home/someone',
            resolveOnPath: nothingOnPath,
            isExecutable: () => false,
        });
        expect(runtime).toMatchObject({
            command: 'gopls',
            origin: 'unavailable',
            recoveryCommand: 'go install golang.org/x/tools/gopls@latest',
        });
        expect(runtime.notes.join(' ')).toContain('Go language server is not installed');
    });

    it('points at install instructions when no single command installs the server', () => {
        const runtime = resolveToolchainRuntime(languageServerPreset('java'), {
            platform: 'linux',
            env: {},
            homeDir: '/home/someone',
            resolveOnPath: nothingOnPath,
            isExecutable: () => false,
        });
        expect(runtime.recoveryCommand).toBeUndefined();
        expect(runtime.notes.join(' ')).toContain('https://github.com/eclipse-jdtls/eclipse.jdt.ls');
    });

    it('offers an npm install for npm-distributed servers on every platform', () => {
        for (const platform of ['linux', 'darwin', 'win32'] as const) {
            const runtime = resolveToolchainRuntime(languageServerPreset('yaml'), {
                platform,
                env: {},
                homeDir: '/home/someone',
                resolveOnPath: nothingOnPath,
                isExecutable: () => false,
            });
            expect(runtime.recoveryCommand).toBe('npm install -g yaml-language-server');
        }
    });

    it('runs a Windows npm shim through Node with the package entry point', () => {
        const shim = 'C:\\Users\\someone\\AppData\\Roaming\\npm\\bash-language-server.cmd';
        const manifest = path.win32.join(
            'C:\\Users\\someone\\AppData\\Roaming\\npm', 'node_modules', 'bash-language-server', 'package.json',
        );
        const runtime = resolveToolchainRuntime(languageServerPreset('shell'), {
            platform: 'win32',
            env: {},
            resolveOnPath: () => shim,
            nodePath: 'C:\\node\\node.exe',
            readFile: (file) => (file === manifest ? JSON.stringify({ bin: { 'bash-language-server': './out/cli.js' } }) : undefined),
        });
        expect(runtime.command).toBe('C:\\node\\node.exe');
        expect(runtime.args).toEqual([
            path.win32.join('C:\\Users\\someone\\AppData\\Roaming\\npm', 'node_modules', 'bash-language-server', 'out', 'cli.js'),
            'start',
        ]);
    });

    it('keeps the shim when the package manifest cannot be read', () => {
        const shim = 'C:\\npm\\yaml-language-server.cmd';
        const runtime = resolveToolchainRuntime(languageServerPreset('yaml'), {
            platform: 'win32',
            env: {},
            resolveOnPath: () => shim,
            readFile: () => undefined,
        });
        expect(runtime.command).toBe(shim);
    });
});

describe('npmEntryPoint', () => {
    const read = (bin: unknown) => () => JSON.stringify({ bin });

    it('reads a string bin field', () => {
        expect(npmEntryPoint('/g/bin/tool', 'tool', 'tool', path.posix, read('cli.js'))).toBe('/g/bin/node_modules/tool/cli.js');
    });

    it('picks the named entry from an object bin field', () => {
        expect(npmEntryPoint('/g/tool', 'pkg', 'tool', path.posix, read({ other: 'a.js', tool: 'b.js' }))).toBe('/g/node_modules/pkg/b.js');
    });

    it('returns undefined for a missing entry or malformed manifest', () => {
        expect(npmEntryPoint('/g/tool', 'pkg', 'tool', path.posix, read({ other: 'a.js' }))).toBeUndefined();
        expect(npmEntryPoint('/g/tool', 'pkg', 'tool', path.posix, () => '{not json')).toBeUndefined();
    });
});

describe('prepareDefinitionForRoot', () => {
    it('applies the resolved executable and carries the install hint', () => {
        const prepared = prepareDefinitionForRoot(languageServerPreset('go'), '/repo', {
            platform: 'linux',
            env: {},
            homeDir: '/home/someone',
            resolveOnPath: nothingOnPath,
            isExecutable: () => false,
        });
        expect(prepared.definition.command).toBe('gopls');
        expect(prepared.commandLabel).toBe('gopls');
        expect(prepared.recoveryCommand).toBe('go install golang.org/x/tools/gopls@latest');
        expect(prepared.runtimeLabel).toBe('Server: not installed');
    });
});
