/**
 * Verifies that createSdkClient() correctly handles working-directory
 * validation, folder-trust registration, and client instantiation.
 *
 * The Copilot client class is mocked so no CLI process is spawned; the
 * tests check the launch (command, args, cwd, env) it is created with.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';

// Suppress logger output during tests


// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

vi.mock('../../src/trusted-folder', () => ({
    ensureFolderTrusted: vi.fn(),
}));

vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => ({
    ...await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>(),
    resolveWorkspaceExecutionContext: vi.fn((cwd?: string) => cwd && (cwd.startsWith(String.raw `\\wsl$`) || cwd.startsWith('/home/tester/'))
        ? { kind: 'wsl', distro: 'Ubuntu', linuxWorkingDirectory: '/home/tester/repo', originalWorkingDirectory: cwd }
        : { kind: 'windows', workingDirectory: cwd }),
    translatePathForHostFilesystem: vi.fn((targetPath: string) => {
        if (targetPath.startsWith('/home/tester/')) {
            return String.raw `\\wsl$\Ubuntu` + targetPath.replace(/\//g, '\\');
        }
        return targetPath;
    })
}));


vi.mock('fs', async () => {
    const actual = await vi.importActual<typeof import('fs')>('fs');
    return { ...actual, existsSync: vi.fn().mockReturnValue(true) };
});

const { capturedOptions, MockCopilotClient } = vi.hoisted(() => {
    const capturedOptions: any[] = [];
    class MockCopilotClient {
        constructor(options?: any) {
            capturedOptions.push(options);
        }
    }
    return { capturedOptions, MockCopilotClient };
});

vi.mock('../../src/copilot-cli/client', () => ({ CopilotCliClient: MockCopilotClient }));

// ---------------------------------------------------------------------------
// Imports (after mocks)
// ---------------------------------------------------------------------------

import {
    createSdkClient,
    resetSystemNodePathCache,
    resolveElectronCopilotSpawn,
    buildElectronCopilotLaunch,
    buildCopilotNativeLaunch,
    findCopilotNativeCliPath,
    type CopilotClientOptions,
    findCopilotSdkRuntimePath,
    resolveCopilotCli,
    getLastCopilotElectronSpawn,
} from '../../src/sdk-client-factory';
import * as trustedFolder from '../../src/trusted-folder';
import * as fs from 'fs';
import * as workspaceExecution from '@plusplusoneplusplus/coc-native';

it('resolves registry tarballs from public npm', () => {
    const root = path.resolve(__dirname, '../../../../');
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
    for (const [name, entry] of Object.entries<{ resolved?: string }>(lock.packages)) {
        if (entry.resolved?.startsWith('https://') || entry.resolved?.startsWith('http://')) {
            expect(new URL(entry.resolved).origin, name).toBe('https://registry.npmjs.org');
        }
    }
});

it('pins the SDK and CLI versions used by all workspaces', () => {
    const root = path.resolve(__dirname, '../../../../');
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
    expect(manifest.dependencies['@github/copilot-sdk']).toBe('1.0.34');
    expect(manifest.devDependencies['@github/copilot']).toBe('1.0.78');
    expect(manifest.overrides['@github/copilot']).toBe('1.0.78');
    // coc keeps the SDK only as the canvas extension API (`@github/copilot-sdk/extension`).
    const coc = JSON.parse(fs.readFileSync(path.join(root, 'packages', 'coc', 'package.json'), 'utf8'));
    expect(coc.dependencies['@github/copilot-sdk']).toBe('1.0.34');
    // coc-agent-sdk runs the runtime with its own client: it pins the runtime packages, not the SDK.
    const agentSdk = JSON.parse(fs.readFileSync(path.join(root, 'packages', 'coc-agent-sdk', 'package.json'), 'utf8'));
    expect(agentSdk.dependencies?.['@github/copilot-sdk'] ?? agentSdk.peerDependencies?.['@github/copilot-sdk']).toBeUndefined();
    const copilotPins = Object.entries(agentSdk.optionalDependencies as Record<string, string>)
        .filter(([name]) => name.startsWith('@github/copilot-sdk-'));
    expect(copilotPins).toHaveLength(8);
    for (const [, version] of copilotPins) expect(version).toBe('1.0.34');
    const forge = JSON.parse(fs.readFileSync(path.join(root, 'packages', 'forge', 'package.json'), 'utf8'));
    expect(forge.dependencies?.['@github/copilot-sdk']).toBeUndefined();
    const sdk = lock.packages['node_modules/@github/copilot-sdk'];
    expect(sdk.version).toBe('1.0.34');
    expect(sdk.dependencies['@github/copilot']).toBeUndefined();
    expect(Object.keys(sdk.optionalDependencies)).toHaveLength(8);
    for (const [name, version] of Object.entries(sdk.optionalDependencies)) {
        expect(version).toBe('1.0.34');
        expect(lock.packages[`node_modules/${name}`]?.version).toBe(version);
    }
    const cli = lock.packages['node_modules/@github/copilot'];
    expect(cli.version).toBe('1.0.78');
    expect(cli.dev).toBe(true);
    for (const name of Object.keys(cli.optionalDependencies)) {
        expect(lock.packages[`node_modules/${name}`]?.version).toBe('1.0.78');
    }
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createSdkClient', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        capturedOptions.length = 0;
        vi.mocked(fs.existsSync).mockImplementation(p => !String(p).includes(SDK_RUNTIME_PKG_FRAGMENT));
    });

    it('creates a client with no workingDirectory when called without options', () => {
        createSdkClient();

        expect(capturedOptions).toHaveLength(1);
        expect(capturedOptions[0].cwd).toBeUndefined();
    });

    it('leaves runtime authentication intact and preserves an explicit token', () => {
        createSdkClient();
        expect(capturedOptions[0].gitHubToken).toBeUndefined();

        createSdkClient({ gitHubToken: 'gho_explicit' });
        expect(capturedOptions[1].gitHubToken).toBe('gho_explicit');
    });

    it.each([false, true])('omits host Entra registration for generic clients with Electron=%s', electron => {
        vi.mocked(fs.existsSync).mockReturnValue(true);
        if (electron) (process.versions as Record<string, string | undefined>).electron = '30.0.0';
        try {
            createSdkClient();
            expect(capturedOptions[0]).not.toHaveProperty('entra');
        } finally {
            delete (process.versions as Record<string, string | undefined>).electron;
        }
    });

    it('preserves explicit SDK Entra options without changing caller options', () => {
        const entra = {
            clientId: '33333333-3333-4333-8333-333333333333',
            matsAppName: 'fixture-host',
            tokenProvider: vi.fn(),
        };
        const options: CopilotClientOptions = { entra };
        createSdkClient(options);
        expect(capturedOptions[0].entra).toBe(entra);
        expect(options).toEqual({ entra });
    });

    it.each(['11111111-1111-4111-8111-111111111111', '', ' ', 'invalid-fixture'])(
        'ignores host and client environment registration values: %j', clientId => {
            vi.stubEnv('COC_ENTRA_CLIENT_ID', clientId);
            try {
                createSdkClient();
                expect(capturedOptions[0]).not.toHaveProperty('entra');
                const options: CopilotClientOptions = { env: { COC_ENTRA_CLIENT_ID: clientId } };
                createSdkClient(options);
                expect(capturedOptions[1]).not.toHaveProperty('entra');
                expect(options).toEqual({ env: { COC_ENTRA_CLIENT_ID: clientId } });
                expect(process.env.COC_ENTRA_CLIENT_ID).toBe(clientId);
            } finally {
                vi.unstubAllEnvs();
            }
        });

    it('disables updates for spawned CLI without changing the host environment', () => {
        vi.stubEnv('COPILOT_AUTO_UPDATE', 'true');
        try {
            createSdkClient({ env: { COPILOT_AUTO_UPDATE: 'true', TEST_VALUE: 'kept' } });
            expect(capturedOptions[0].env).toMatchObject({
                COPILOT_AUTO_UPDATE: 'false',
                TEST_VALUE: 'kept',
            });
            expect(process.env.COPILOT_AUTO_UPDATE).toBe('true');
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('creates a client with no workingDirectory when workingDirectory is undefined', () => {
        createSdkClient({ workingDirectory: undefined });

        expect(capturedOptions).toHaveLength(1);
        expect(capturedOptions[0].cwd).toBeUndefined();
    });

    it('defaults Entra scope binding without changing the host environment', () => {
        vi.stubEnv('COPILOT_ENTRA_ONEAUTH_SCOPE_BINDING_MODE', undefined);
        try {
            createSdkClient();
            expect(capturedOptions[0].env.COPILOT_ENTRA_ONEAUTH_SCOPE_BINDING_MODE).toBe('allow_unbound_scopes');
            expect(process.env.COPILOT_ENTRA_ONEAUTH_SCOPE_BINDING_MODE).toBeUndefined();
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('preserves explicit host and client scope binding overrides', () => {
        vi.stubEnv('COPILOT_ENTRA_ONEAUTH_SCOPE_BINDING_MODE', 'strict');
        try {
            createSdkClient();
            expect(capturedOptions[0].env.COPILOT_ENTRA_ONEAUTH_SCOPE_BINDING_MODE).toBe('strict');
            createSdkClient({ env: { COPILOT_ENTRA_ONEAUTH_SCOPE_BINDING_MODE: 'allow_unbound_scopes' } });
            expect(capturedOptions[1].env.COPILOT_ENTRA_ONEAUTH_SCOPE_BINDING_MODE).toBe('allow_unbound_scopes');
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('passes workingDirectory to the CopilotClient constructor when provided', () => {
        createSdkClient({ workingDirectory: '/some/project' });

        expect(capturedOptions).toHaveLength(1);
        expect(capturedOptions[0].cwd).toBe('/some/project');
    });

    it('calls ensureFolderTrusted with workingDirectory when provided', () => {
        createSdkClient({ workingDirectory: '/my/repo' });

        expect(trustedFolder.ensureFolderTrusted).toHaveBeenCalledOnce();
        expect(trustedFolder.ensureFolderTrusted).toHaveBeenCalledWith('/my/repo');
    });

    it('does NOT call ensureFolderTrusted when no workingDirectory is given', () => {
        createSdkClient();

        expect(trustedFolder.ensureFolderTrusted).not.toHaveBeenCalled();
    });

    it('still creates client successfully when ensureFolderTrusted throws', () => {
        vi.mocked(trustedFolder.ensureFolderTrusted).mockImplementation(() => {
            throw new Error('Permission denied');
        });

        const client = createSdkClient({ workingDirectory: '/protected/path' });

        expect(client).toBeDefined();
        expect(capturedOptions).toHaveLength(1);
        expect(capturedOptions[0].cwd).toBe('/protected/path');
    });

    it('returns the created client instance', () => {
        const client = createSdkClient({ workingDirectory: '/project' });

        expect(client).toBeInstanceOf(MockCopilotClient);
    });

    it('does NOT warn when workingDirectory exists', () => {
        vi.mocked(fs.existsSync).mockReturnValue(true);

        createSdkClient({ workingDirectory: '/existing/dir' });

        expect(fs.existsSync).toHaveBeenCalledWith('/existing/dir');
    });

    it('checks existsSync when workingDirectory is provided', () => {
        vi.mocked(fs.existsSync).mockImplementation(p => String(p) !== '/nonexistent/dir');

        const client = createSdkClient({ workingDirectory: '/nonexistent/dir' });

        expect(client).toBeDefined();
        expect(fs.existsSync).toHaveBeenCalledWith('/nonexistent/dir');
    });

    it('does NOT validate a workingDirectory when none is given', () => {
        createSdkClient();

        // CLI-layout resolution probes node_modules paths; nothing else may be
        // stat'd when there is no workingDirectory to validate.
        const nonCliProbes = vi.mocked(fs.existsSync).mock.calls
            .map(([p]) => String(p))
            .filter((p) => !p.includes(path.join('node_modules', '@github')));
        expect(nonCliProbes).toEqual([]);
    });

    it('routes WSL working directories to the host filesystem for the Windows Copilot CLI', () => {
        const workingDirectory = String.raw`\\wsl$\Ubuntu\home\tester\repo`;
        createSdkClient({ workingDirectory });

        expect(workspaceExecution.resolveWorkspaceExecutionContext).toHaveBeenCalledWith(workingDirectory);
        expect(workspaceExecution.translatePathForHostFilesystem).toHaveBeenCalledWith(
            workingDirectory,
            expect.objectContaining({
                kind: 'wsl',
                linuxWorkingDirectory: '/home/tester/repo',
            }),
        );
        expect(capturedOptions[0].cwd).toBe(workingDirectory);
        expect(trustedFolder.ensureFolderTrusted).toHaveBeenCalledWith(workingDirectory);
        expect(fs.existsSync).toHaveBeenCalledWith(workingDirectory);
    });

    it('translates Linux-style WSL working directories to host UNC paths', () => {
        createSdkClient({ workingDirectory: '/home/tester/repo' });

        expect(workspaceExecution.translatePathForHostFilesystem).toHaveBeenCalledWith(
            '/home/tester/repo',
            expect.objectContaining({
                kind: 'wsl',
                linuxWorkingDirectory: '/home/tester/repo',
            }),
        );
        expect(capturedOptions[0].cwd).toBe(String.raw`\\wsl$\Ubuntu\home\tester\repo`);
        expect(trustedFolder.ensureFolderTrusted).toHaveBeenCalledWith(String.raw`\\wsl$\Ubuntu\home\tester\repo`);
        expect(fs.existsSync).toHaveBeenCalledWith(String.raw`\\wsl$\Ubuntu\home\tester\repo`);
    });
});

// Path fragments used to distinguish the two CLI layouts in existsSync mocks.
const INDEX_JS_FRAGMENT = path.join('@github', 'copilot', 'index.js');
const NATIVE_PKG_FRAGMENT = path.join('@github', `copilot-${process.platform}-${process.arch}`);
const SDK_RUNTIME_PLATFORM = `${process.platform}-${process.arch}`;
const SDK_RUNTIME_PKG_FRAGMENT = path.join('@github', 'copilot-sdk-');

/** existsSync mock: the >= 1.0.62 layout — no index.js, native binary present. */
function mockNativeOnlyLayout(): void {
    vi.mocked(fs.existsSync).mockImplementation((p) => {
        const s = String(p);
        if (s.includes(SDK_RUNTIME_PKG_FRAGMENT)) return false;
        if (s.endsWith(INDEX_JS_FRAGMENT)) return false;
        if (s.includes(NATIVE_PKG_FRAGMENT)) return true;
        return true; // workingDirectory etc.
    });
}

describe('createSdkClient — Electron launch', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        capturedOptions.length = 0;
        vi.mocked(fs.existsSync).mockImplementation(p => !String(p).includes(SDK_RUNTIME_PKG_FRAGMENT));
        resetSystemNodePathCache();
    });

    afterEach(() => {
        delete (process.versions as Record<string, string | undefined>).electron;
        resetSystemNodePathCache();
    });

    it('launches the JS CLI with the system node when running under Electron', () => {
        (process.versions as Record<string, string | undefined>).electron = '30.0.0';

        createSdkClient({ workingDirectory: '/project' });

        expect(capturedOptions).toHaveLength(1);
        const launch = capturedOptions[0];
        // The command must be an absolute path to the system node binary
        expect(path.isAbsolute(launch.command)).toBe(true);
        expect(launch.args).toHaveLength(1);
        expect(launch.args[0]).toContain(path.join('@github', 'copilot', 'index.js'));
        // Must set env without ELECTRON_RUN_AS_NODE
        expect(capturedOptions[0].env).toBeDefined();
        expect(capturedOptions[0].env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    });

    it('runs the JS CLI under this process\'s Node when not running under Electron', () => {
        createSdkClient({ workingDirectory: '/project' });

        expect(capturedOptions[0].command).toBe(process.execPath);
        expect(capturedOptions[0].args[0]).toContain(path.join('@github', 'copilot', 'index.js'));
    });

    it.each([false, true])('throws a clear error when no Copilot runtime is installed (Electron=%s)', electron => {
        if (electron) (process.versions as Record<string, string | undefined>).electron = '30.0.0';
        vi.mocked(fs.existsSync).mockReturnValue(false);

        expect(() => createSdkClient()).toThrow(/Copilot CLI runtime not found/);
        expect(capturedOptions).toHaveLength(0);
    });

    it('records the electron spawn resolution for diagnostics', () => {
        (process.versions as Record<string, string | undefined>).electron = '30.0.0';

        createSdkClient({ workingDirectory: '/project' });

        const spawn = getLastCopilotElectronSpawn();
        expect(spawn).toBeDefined();
        expect(spawn!.cliPath).toContain(path.join('@github', 'copilot', 'index.js'));
        // `which node` resolves in the test runner, so a real system node is used.
        expect(spawn!.mode).toBe('system-node');
        expect(path.isAbsolute(spawn!.nodeRuntime)).toBe(true);
    });

    it('spawns the native platform binary directly when index.js is absent (copilot >= 1.0.62 layout)', () => {
        (process.versions as Record<string, string | undefined>).electron = '30.0.0';
        mockNativeOnlyLayout();

        createSdkClient({ workingDirectory: '/project' });

        const launch = capturedOptions[0];
        expect(launch.command).toContain(NATIVE_PKG_FRAGMENT);
        // The native binary needs no wrapper args; the client appends --headless etc.
        expect(launch.args).toEqual([]);
        expect(capturedOptions[0].env).toBeDefined();
        expect(capturedOptions[0].env.ELECTRON_RUN_AS_NODE).toBeUndefined();

        const spawn = getLastCopilotElectronSpawn();
        expect(spawn!.mode).toBe('native-binary');
        expect(spawn!.cliPath).toContain(NATIVE_PKG_FRAGMENT);
    });

    it.each(['js', 'native'])('preserves client scope binding overrides in Electron %s launches', layout => {
        (process.versions as Record<string, string | undefined>).electron = '30.0.0';
        if (layout === 'native') mockNativeOnlyLayout();
        createSdkClient({ env: { COPILOT_ENTRA_ONEAUTH_SCOPE_BINDING_MODE: 'strict', FIXTURE_ENV: 'kept' } });
        expect(capturedOptions[0].env).toMatchObject({
            COPILOT_ENTRA_ONEAUTH_SCOPE_BINDING_MODE: 'strict', FIXTURE_ENV: 'kept',
        });
    });

    it.each(['js', 'native'])('defaults scope binding in Electron %s launches', layout => {
        (process.versions as Record<string, string | undefined>).electron = '30.0.0';
        if (layout === 'native') mockNativeOnlyLayout();
        vi.stubEnv('COPILOT_ENTRA_ONEAUTH_SCOPE_BINDING_MODE', undefined);
        try {
            createSdkClient();
            expect(capturedOptions[0].env.COPILOT_ENTRA_ONEAUTH_SCOPE_BINDING_MODE).toBe('allow_unbound_scopes');
        } finally {
            vi.unstubAllEnvs();
        }
    });
});

describe('createSdkClient — native binary override outside Electron', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        capturedOptions.length = 0;
        resetSystemNodePathCache();
    });

    afterEach(() => {
        resetSystemNodePathCache();
    });

    it('spawns the native binary under plain Node when only the native layout is installed', () => {
        mockNativeOnlyLayout();

        createSdkClient({ workingDirectory: '/project' });

        expect(capturedOptions[0].command).toContain(NATIVE_PKG_FRAGMENT);
        expect(capturedOptions[0].args).toEqual([]);
    });

    it('runs index.js under this Node when it exists and no SDK runtime is installed', () => {
        vi.mocked(fs.existsSync).mockImplementation(p => !String(p).includes(SDK_RUNTIME_PKG_FRAGMENT));

        createSdkClient({ workingDirectory: '/project' });

        expect(capturedOptions[0].command).toBe(process.execPath);
        expect(capturedOptions[0].env.COPILOT_AUTO_UPDATE).toBe('false');
    });

    it.each([false, true])('spawns the SDK runtime directly with Electron=%s even when standalone CLI layouts exist', electron => {
        vi.mocked(fs.existsSync).mockReturnValue(true);
        if (electron) (process.versions as Record<string, string | undefined>).electron = '30.0.0';
        vi.stubEnv('COPILOT_SDK_DEFAULT_CONNECTION', 'inprocess');
        try {
            createSdkClient();

            expect(capturedOptions[0]).toMatchObject({
                command: expect.stringContaining(SDK_RUNTIME_PKG_FRAGMENT), args: [],
            });
            expect(capturedOptions[0].env.COPILOT_AUTO_UPDATE).toBe('false');
        } finally {
            delete (process.versions as Record<string, string | undefined>).electron;
            vi.unstubAllEnvs();
        }
    });
});

describe('resolveElectronCopilotSpawn', () => {
    it('prefers a real system node when one is found', () => {
        const spawn = resolveElectronCopilotSpawn('/cli/index.js', '/usr/bin/node', '/Apps/CoC/Electron');
        expect(spawn).toEqual({ nodeRuntime: '/usr/bin/node', cliPath: '/cli/index.js', mode: 'system-node' });
    });

    it('falls back to the Electron binary (Node mode) when no system node is found', () => {
        // e.g. an nvm-only machine whose `node` is not on a GUI app's PATH.
        const spawn = resolveElectronCopilotSpawn('/cli/index.js', undefined, '/Apps/CoC/Electron');
        expect(spawn).toEqual({ nodeRuntime: '/Apps/CoC/Electron', cliPath: '/cli/index.js', mode: 'electron-node' });
    });
});

describe('findCopilotNativeCliPath / resolveCopilotCli', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('finds the native platform binary by walking up node_modules', () => {
        mockNativeOnlyLayout();

        const found = findCopilotNativeCliPath('/repo/packages/coc-agent-sdk/dist');

        expect(found).toBeDefined();
        expect(found).toContain(NATIVE_PKG_FRAGMENT);
        const expectedName = process.platform === 'win32' ? 'copilot.exe' : 'copilot';
        expect(path.basename(found!)).toBe(expectedName);
    });

    it('returns undefined when no native platform package exists', () => {
        vi.mocked(fs.existsSync).mockReturnValue(false);

        expect(findCopilotNativeCliPath('/repo')).toBeUndefined();
    });

    it('resolveCopilotCli prefers the pinned SDK runtime over standalone CLI layouts', () => {
        vi.mocked(fs.existsSync).mockReturnValue(true);

        const resolution = resolveCopilotCli('/repo');

        expect(resolution).toEqual({ kind: 'native', path: expect.stringContaining(SDK_RUNTIME_PKG_FRAGMENT) });
    });

    it('resolveCopilotCli falls back to index.js when SDK runtime packages are absent', () => {
        vi.mocked(fs.existsSync).mockImplementation(p => String(p).includes(INDEX_JS_FRAGMENT));

        expect(resolveCopilotCli('/repo')).toEqual({ kind: 'js', path: expect.stringContaining(INDEX_JS_FRAGMENT) });
    });

    it('resolveCopilotCli falls back to the native binary when index.js is absent', () => {
        mockNativeOnlyLayout();

        const resolution = resolveCopilotCli('/repo');

        expect(resolution).toEqual({ kind: 'native', path: expect.stringContaining(NATIVE_PKG_FRAGMENT) });
    });

    it('finds the runtime from the current SDK platform package', () => {
        vi.mocked(fs.existsSync).mockImplementation((p) => String(p).includes(SDK_RUNTIME_PKG_FRAGMENT));

        const found = findCopilotSdkRuntimePath('/repo/packages/coc-agent-sdk/dist');

        expect(found).toContain(SDK_RUNTIME_PKG_FRAGMENT);
        expect(found).toContain(path.join('prebuilds', SDK_RUNTIME_PLATFORM));
        expect(path.basename(found!)).toBe(process.platform === 'win32' ? 'copilot-runtime.exe' : 'copilot-runtime');
    });

    it.each([
        ['darwin', 'arm64', 'darwin-arm64'],
        ['darwin', 'x64', 'darwin-x64'],
        ['linux', 'arm64', 'linux-arm64'],
        ['linux', 'x64', 'linux-x64'],
        ['linux', 'arm64', 'linuxmusl-arm64'],
        ['linux', 'x64', 'linuxmusl-x64'],
        ['win32', 'arm64', 'win32-arm64'],
        ['win32', 'x64', 'win32-x64'],
    ] as const)('finds the %s %s runtime in %s', (platform, arch, packagePlatform) => {
        const executable = platform === 'win32' ? 'copilot-runtime.exe' : 'copilot-runtime';
        const relative = path.join('node_modules', '@github', `copilot-sdk-${packagePlatform}`,
            'prebuilds', packagePlatform, executable);
        vi.mocked(fs.existsSync).mockImplementation(p => String(p).endsWith(relative));

        expect(findCopilotSdkRuntimePath(path.resolve('fixture'), platform, arch)).toBe(path.resolve('fixture', relative));
    });

    it('resolves the pinned SDK runtime outside asar', () => {
        vi.mocked(fs.existsSync).mockImplementation(p => String(p).includes(SDK_RUNTIME_PKG_FRAGMENT));

        const resolution = resolveCopilotCli(path.resolve('resources', 'app.asar', 'dist'));

        expect(resolution).toEqual({ kind: 'native', path: expect.stringContaining(`app.asar.unpacked${path.sep}`) });
        expect(resolution!.path).toContain(SDK_RUNTIME_PKG_FRAGMENT);
    });

    it('resolveCopilotCli falls back to the current SDK runtime package', () => {
        vi.mocked(fs.existsSync).mockImplementation((p) => String(p).includes(SDK_RUNTIME_PKG_FRAGMENT));

        const resolution = resolveCopilotCli('/repo');

        expect(resolution).toEqual({ kind: 'native', path: expect.stringContaining(SDK_RUNTIME_PKG_FRAGMENT) });
    });

    it('resolveCopilotCli returns undefined when neither layout is installed', () => {
        vi.mocked(fs.existsSync).mockReturnValue(false);

        expect(resolveCopilotCli('/repo')).toBeUndefined();
    });

    it('resolveCopilotCli rewrites asar paths to the unpacked copy', () => {
        const sep = path.sep;
        const asarStart = `${sep}Apps${sep}CoC${sep}resources${sep}app.asar${sep}dist`;
        mockNativeOnlyLayout();

        const resolution = resolveCopilotCli(asarStart);

        expect(resolution!.kind).toBe('native');
        expect(resolution!.path).toContain(`app.asar.unpacked${sep}`);
        expect(resolution!.path).not.toContain(`app.asar${sep}node_modules`);
    });
});

describe('buildCopilotNativeLaunch', () => {
    it('spawns the binary directly with no wrapper args and strips ELECTRON_RUN_AS_NODE', () => {
        const { command, args, env, spawn } = buildCopilotNativeLaunch(
            '/unpacked/@github/copilot-darwin-arm64/copilot',
            { PATH: '/x', ELECTRON_RUN_AS_NODE: '1', FOO: 'bar', UNSET: undefined },
        );

        expect(command).toBe('/unpacked/@github/copilot-darwin-arm64/copilot');
        expect(args).toEqual([]);
        expect(env).toEqual({ PATH: '/x', FOO: 'bar' });
        expect(spawn).toEqual({
            nodeRuntime: '/unpacked/@github/copilot-darwin-arm64/copilot',
            cliPath: '/unpacked/@github/copilot-darwin-arm64/copilot',
            mode: 'native-binary',
        });
    });
});

describe('buildElectronCopilotLaunch', () => {
    it('uses system node and strips ELECTRON_RUN_AS_NODE from the child env', () => {
        const { command, args, env, spawn } = buildElectronCopilotLaunch(
            '/unpacked/@github/copilot/index.js',
            '/usr/bin/node',
            '/Apps/CoC/Electron',
            { PATH: '/x', ELECTRON_RUN_AS_NODE: '1', FOO: 'bar' },
        );

        expect(spawn.mode).toBe('system-node');
        expect(command).toBe('/usr/bin/node');
        expect(args).toEqual(['/unpacked/@github/copilot/index.js']);
        expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
        expect(env.FOO).toBe('bar');
    });

    it('runs the Electron binary in Node mode when no system node is found', () => {
        const { command, args, env, spawn } = buildElectronCopilotLaunch(
            '/cli/index.js',
            undefined,
            '/Apps/CoC/Electron',
            { PATH: '/x', ELECTRON_RUN_AS_NODE: '1' },
        );

        expect(spawn.mode).toBe('electron-node');
        expect(command).toBe('/Apps/CoC/Electron');
        expect(args).toEqual(['/cli/index.js']);
        // The child must run the Electron binary AS Node to execute index.js.
        expect(env.ELECTRON_RUN_AS_NODE).toBe('1');
    });
});
