/**
 * One-click install of toolchain servers into CoC's data folder: the command
 * each package manager runs, what happens without that package manager, and
 * how an install reports success, failure and concurrent requests.
 */

import { languageServerPreset } from '@plusplusoneplusplus/coc-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    buildInstallCommand,
    installableDefinitionIds,
    managedServerDirs,
    managedServerRoot,
} from '@plusplusoneplusplus/coc-native';
import { installLanguageServer } from '../../../src/server/language-servers/installer';
import { resolveToolchainRuntime } from '@plusplusoneplusplus/coc-native';

const onPath = (tools: Record<string, string>) => (command: string) => tools[command];

let dataDir: string;
beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-lsp-install-'));
});
afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('buildInstallCommand', () => {
    const root = '/data/language-servers/x';

    it('installs an npm server under the managed folder without touching globals', () => {
        expect(buildInstallCommand('yaml', root, { platform: 'linux', env: {}, resolveOnPath: onPath({ npm: '/usr/bin/npm' }) }))
            .toEqual({
                command: '/usr/bin/npm',
                args: ['install', '--prefix', root, '--no-save', '--no-audit', '--no-fund', 'yaml-language-server'],
                env: {},
            });
    });

    it('runs npm-cli.js through Node on Windows instead of npm.cmd', () => {
        const npmCmd = 'C:\\node\\npm.cmd';
        const cli = path.win32.join('C:\\node', 'node_modules', 'npm', 'bin', 'npm-cli.js');
        const command = buildInstallCommand('shell', 'C:\\data\\ls\\shell', {
            platform: 'win32',
            env: {},
            resolveOnPath: onPath({ npm: npmCmd }),
            exists: (candidate) => candidate === cli,
            nodePath: 'C:\\node\\node.exe',
        });
        expect(command?.command).toBe('C:\\node\\node.exe');
        expect(command?.args[0]).toBe(cli);
        expect(command?.args).toContain('bash-language-server');
    });

    it('points GOBIN at the managed bin folder for gopls', () => {
        const command = buildInstallCommand('go', root, { platform: 'linux', env: { HOME: '/h' }, resolveOnPath: onPath({ go: '/usr/bin/go' }) });
        expect(command).toMatchObject({ command: '/usr/bin/go', args: ['install', 'golang.org/x/tools/gopls@latest'] });
        expect(command?.env.GOBIN).toBe(path.posix.join(root, 'bin'));
        expect(command?.env.HOME).toBe('/h');
    });

    it('installs a pinned Roslyn server into a dotnet tool path', () => {
        expect(buildInstallCommand('csharp', root, { platform: 'linux', env: {}, resolveOnPath: onPath({ dotnet: '/usr/bin/dotnet' }) })?.args)
            .toEqual(['tool', 'install', '--tool-path', path.posix.join(root, 'bin'), 'roslyn-language-server', '--version', expect.any(String)]);
    });

    it('installs ruby-lsp into the managed gem home', () => {
        const command = buildInstallCommand('ruby', root, { platform: 'linux', env: {}, resolveOnPath: onPath({ gem: '/usr/bin/gem' }) });
        expect(command?.args).toEqual(['install', '--install-dir', root, '--bindir', path.posix.join(root, 'bin'), '--no-document', 'ruby-lsp']);
        expect(command?.env.GEM_HOME).toBe(root);
    });

    it('returns nothing when the package manager is missing or there is no installer', () => {
        expect(buildInstallCommand('go', root, { platform: 'linux', env: {}, resolveOnPath: () => undefined })).toBeUndefined();
        expect(buildInstallCommand('java', root, { platform: 'linux', env: {}, resolveOnPath: () => '/usr/bin/x' })).toBeUndefined();
        expect(buildInstallCommand('ruby', 'C:\\r', { platform: 'win32', env: {}, resolveOnPath: () => 'C:\\Ruby\\bin\\gem.cmd' })).toBeUndefined();
    });
});

describe('installableDefinitionIds', () => {
    it('lists only servers whose package manager is present', () => {
        expect(installableDefinitionIds({ platform: 'linux', env: {}, resolveOnPath: onPath({ npm: '/usr/bin/npm' }) }).filter((id) => id !== 'java').sort())
            .toEqual(['php', 'shell', 'yaml']);
        expect(installableDefinitionIds({ platform: 'linux', env: {}, resolveOnPath: () => undefined }).filter((id) => id !== 'java')).toEqual([]);
    });
});

describe('installLanguageServer', () => {
    const deps = { platform: 'linux' as const, env: {}, resolveOnPath: onPath({ go: '/usr/bin/go', npm: '/usr/bin/npm' }) };

    it('runs the installer in the managed folder and reports success', async () => {
        const run = vi.fn(async () => ({ code: 0, output: 'ok' }));
        await expect(installLanguageServer(dataDir, 'go', { ...deps, run })).resolves.toEqual({ ok: true });
        expect(run).toHaveBeenCalledWith(expect.objectContaining({ command: '/usr/bin/go' }), managedServerRoot(dataDir, 'go'), expect.any(Number));
        expect(fs.existsSync(path.join(managedServerRoot(dataDir, 'go'), 'bin'))).toBe(true);
    });

    it('reports a failed install with the tail of its output', async () => {
        const run = vi.fn(async () => ({ code: 1, output: 'line 1\nnetwork unreachable' }));
        const result = await installLanguageServer(dataDir, 'yaml', { ...deps, run });
        expect(result).toMatchObject({ ok: false, reason: 'failed' });
        expect(result.ok ? '' : result.message).toContain('network unreachable');
    });

    it('says which package manager is missing', async () => {
        const result = await installLanguageServer(dataDir, 'csharp', { ...deps, run: vi.fn() });
        expect(result).toMatchObject({ ok: false, reason: 'missing-tool' });
        expect(result.ok ? '' : result.message).toContain('dotnet');
    });

    it('refuses a definition it cannot install', async () => {
        await expect(installLanguageServer(dataDir, 'kotlin', deps)).resolves.toMatchObject({ ok: false, reason: 'unsupported' });
    });

    it('shares one install between concurrent requests', async () => {
        let finish!: () => void;
        const run = vi.fn(() => new Promise<{ code: number; output: string }>((resolve) => {
            finish = () => resolve({ code: 0, output: '' });
        }));
        const first = installLanguageServer(dataDir, 'go', { ...deps, run });
        const second = installLanguageServer(dataDir, 'go', { ...deps, run });
        await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
        finish();
        await expect(Promise.all([first, second])).resolves.toEqual([{ ok: true }, { ok: true }]);
    });
});

describe('discovery of a managed install', () => {
    it('finds gopls in the managed bin folder before toolchain folders', () => {
        const gopls = path.join(managedServerDirs(dataDir, 'go')[0], 'gopls');
        const runtime = resolveToolchainRuntime(languageServerPreset('go'), {
            dataDir,
            env: {},
            resolveOnPath: () => undefined,
            // Windows adds an extension from PATHEXT.
            isExecutable: (candidate) => candidate.startsWith(gopls),
        });
        expect(runtime.command.startsWith(gopls)).toBe(true);
        expect(runtime).toMatchObject({ origin: 'managed', label: 'Server: installed by CoC' });
    });

    it('runs a managed npm server on Windows through its package entry', () => {
        const root = 'C:\\coc\\language-servers\\yaml';
        const shim = path.win32.join(root, 'node_modules', '.bin', 'yaml-language-server.cmd');
        const manifest = path.win32.join(root, 'node_modules', 'yaml-language-server', 'package.json');
        const runtime = resolveToolchainRuntime(languageServerPreset('yaml'), {
            platform: 'win32',
            env: {},
            resolveOnPath: () => shim,
            nodePath: 'node.exe',
            readFile: (file) => (file === manifest ? JSON.stringify({ bin: { 'yaml-language-server': './bin/yaml-language-server' } }) : undefined),
        });
        expect(runtime.args[0]).toBe(path.win32.join(root, 'node_modules', 'yaml-language-server', 'bin', 'yaml-language-server'));
    });

    it('has no managed folders for a server CoC cannot install', () => {
        expect(managedServerDirs(dataDir, 'java')).toEqual([]);
    });
});
