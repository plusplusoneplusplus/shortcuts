import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pairings } from '../../src/sdks';
import * as cli from '../../src/devtunnel/cli';
import * as host from '../../src/devtunnel/host';
import { COC_DEVTUNNEL_PROFILE } from '../../src/devtunnel/profiles/coc';
import { createDevTunnelRuntime } from '../../src/devtunnel/runtime';
import type { DevTunnelPairingAdapter, DevTunnelProfile } from '../../src/devtunnel/profile';

const mocks = vi.hoisted(() => ({
    native: vi.fn(), load: vi.fn(), pairings: vi.fn(), instance: {},
    mint: vi.fn(), phone: vi.fn(),
    core: {
        NativeDevTunnelHostRecovery: class {
            endEpisode() {}
            reset() {}
            nudge() {}
            attemptFailed() { return false; }
            disconnected() { return false; }
            nextDelay() { return { delayMs: 2000, attempt: 1 }; }
            probeResult() { return false; }
        },
        defaultDevTunnelId: vi.fn(), parseDevTunnelConfigText: vi.fn(), formatDevTunnelConfig: vi.fn(),
        canonicalDevTunnelPublicUrl: vi.fn(), resolveDevTunnelDurationMs: vi.fn(),
        devTunnelSingleHttpPort: vi.fn(), devTunnelPortListUrl: vi.fn(), devTunnelReconcileStep: vi.fn(),
        parseDevTunnelHostConnections: vi.fn(), selectDevTunnelUrl: vi.fn(), runDevTunnelCli: vi.fn(),
    },
}));
vi.mock('../../src/sdks', () => ({
    Pairings: class { constructor(options: unknown) { mocks.pairings(options); return mocks.instance; } },
    mintTunnelAccess: mocks.mint,
    mintPhoneTunnelAccess: mocks.phone,
}));
vi.mock('../../src/devtunnel/native', async importOriginal => {
    const original = await importOriginal<typeof import('../../src/devtunnel/native')>();
    return {
        ...original,
        native: () => ({
            ...mocks.native(),
            NativeDevTunnelHostManager: original.native().NativeDevTunnelHostManager,
        }),
    };
});

const URL = 'https://sample-4000.usw2.devtunnels.ms';
const config = { tunnelId: 'box-coc', enabled: false, version: 1 };
const result = { exitCode: 0, stdout: 'fixture', stderr: '' };
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
function customProfile(): DevTunnelProfile {
    return {
        ...COC_DEVTUNNEL_PROFILE, id: 'sample', preferenceFileName: 'sample-tunnel.json',
        defaultTunnelSuffix: 'sample', cliFallbackDirectory: ['.sample', 'tools'],
        environment: {
            tunnelId: 'SAMPLE_TUNNEL_ID', tunnelUrl: 'SAMPLE_TUNNEL_URL', cliTimeout: 'SAMPLE_CLI_SEC',
            urlTimeout: 'SAMPLE_URL_SEC', restartInterval: 'SAMPLE_RESTART_HOURS', livenessInterval: 'SAMPLE_LIVE_SEC',
        },
        pairing: { capability: 'sample' },
    };
}

function customAdapters(): Readonly<Record<string, DevTunnelPairingAdapter>> {
    return { sample: {
        create: vi.fn(() => mocks.instance as Pairings),
        mintAccess: vi.fn().mockResolvedValue({ url: URL, token: 'sample', expiresAt: new Date(123) }),
    } };
}

beforeEach(() => {
    vi.resetAllMocks();
    mocks.native.mockReturnValue(mocks.core);
    mocks.core.defaultDevTunnelId.mockReturnValue('box-coc');
    mocks.core.parseDevTunnelConfigText.mockReturnValue(config);
    mocks.core.formatDevTunnelConfig.mockReturnValue({ text: 'native-formatted-config' });
    mocks.core.canonicalDevTunnelPublicUrl.mockReturnValue(URL);
    // Canned capability responses: parsing, validation and reconcile stay native.
    mocks.core.resolveDevTunnelDurationMs.mockReturnValue(1234);
    mocks.core.devTunnelSingleHttpPort.mockReturnValue(4000);
    mocks.core.devTunnelPortListUrl.mockReturnValue(URL);
    mocks.core.parseDevTunnelHostConnections.mockReturnValue(1);
    mocks.core.selectDevTunnelUrl.mockReturnValue(URL);
    mocks.mint.mockResolvedValue({ url: URL, token: 'token', expiresAtMs: 123 });
    mocks.phone.mockResolvedValue({ url: URL, token: 'phone', expiresAtMs: 456, scope: 'port' });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('profile runtime', () => {
    it('resolves registered capability names and rejects unsupported discovery settings before state access', () => {
        const readText = vi.fn();
        expect(() => createDevTunnelRuntime({ profile: { ...COC_DEVTUNNEL_PROFILE, pairing: { capability: 'unknown' } }, dataDir: 'data', getPort: () => 4000, store: { readText } })).toThrow('Unsupported Dev Tunnel pairing capability');
        for (const profile of [
            { ...COC_DEVTUNNEL_PROFILE, preferenceFileName: 'other.json' },
            { ...COC_DEVTUNNEL_PROFILE, cliFallbackDirectory: ['.other', 'bin'] },
            { ...COC_DEVTUNNEL_PROFILE, environment: { ...COC_DEVTUNNEL_PROFILE.environment, tunnelId: 'OTHER_TUNNEL_ID' } },
        ]) {
            expect(() => createDevTunnelRuntime({ profile, dataDir: 'data', getPort: () => 4000, store: { readText } })).toThrow('CoC pairing requires');
        }
        expect(readText).not.toHaveBeenCalled();
        expect(mocks.load).not.toHaveBeenCalled();
        expect(mocks.pairings).not.toHaveBeenCalled();
        expect(mocks.mint).not.toHaveBeenCalled();
    });

    it('constructs lazily and preserves the default profile and missing-config defaults', () => {
        const readText = vi.fn(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); });
        const runtime = createDevTunnelRuntime({ dataDir: 'data', getPort: () => undefined, store: { readText } });
        expect(mocks.native).not.toHaveBeenCalled();
        expect(mocks.load).not.toHaveBeenCalled();
        expect(mocks.pairings).not.toHaveBeenCalled();
        expect(COC_DEVTUNNEL_PROFILE).toMatchObject({
            id: 'coc', preferenceFileName: 'desktop-devtunnel.json', defaultTunnelSuffix: 'coc', cliFallbackDirectory: ['.coc', 'bin'],
            environment: { tunnelId: 'COC_DEVTUNNEL_ID', tunnelUrl: 'COC_DEVTUNNEL_URL', cliTimeout: 'COC_DEVTUNNEL_CLI_TIMEOUT_SEC', urlTimeout: 'COC_DEVTUNNEL_URL_TIMEOUT', restartInterval: 'COC_DEVTUNNEL_RESTART_INTERVAL_HOURS', livenessInterval: 'COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC' },
        });
        expect(runtime.readConfig()).toEqual(config);
        expect(runtime.defaultConfig()).toEqual(config);
        expect(runtime.defaultTunnelId()).toBe('box-coc');
        expect(readText).toHaveBeenCalledWith(path.join('data', 'desktop-devtunnel.json'));
        expect(mocks.core.defaultDevTunnelId).toHaveBeenCalledWith(os.hostname(), 'coc');
    });

    it('scopes store paths, suffixes and lazy data directories through the existing atomic store', () => {
        const profile = customProfile();
        let dataDir = 'first';
        const readText = vi.fn().mockReturnValue('native-input');
        const writeText = vi.fn(), rename = vi.fn(), ensureDir = vi.fn();
        const runtime = createDevTunnelRuntime({ profile, pairingAdapters: customAdapters(), dataDir: () => dataDir, getPort: () => 4000, store: { readText, writeText, rename, ensureDir } });
        expect(runtime.readConfig()).toEqual(config);
        expect(mocks.core.parseDevTunnelConfigText).toHaveBeenCalledWith('native-input');
        runtime.defaultTunnelId();
        expect(mocks.core.defaultDevTunnelId).toHaveBeenLastCalledWith(os.hostname(), 'sample');
        dataDir = 'second';
        runtime.setEnabled(true);
        runtime.setTunnelId('new-tunnel');
        runtime.setPublicUrl(URL);
        expect(readText).toHaveBeenCalledWith(path.join('first', profile.preferenceFileName));
        expect(ensureDir).toHaveBeenCalledWith('second');
        expect(writeText).toHaveBeenCalledWith(path.join('second', `${profile.preferenceFileName}.tmp`), 'native-formatted-config');
        expect(rename).toHaveBeenCalledWith(path.join('second', `${profile.preferenceFileName}.tmp`), path.join('second', profile.preferenceFileName));
        const override = createDevTunnelRuntime({ profile, pairingAdapters: customAdapters(), dataDir: 'other', getPort: () => 1, store: { readText, fileName: 'explicit.json', defaultSuffix: 'explicit' } });
        override.readConfig(); override.defaultConfig(); override.defaultTunnelId();
        expect(readText).toHaveBeenCalledWith(path.join('other', 'explicit.json'));
        expect(mocks.core.defaultDevTunnelId).toHaveBeenLastCalledWith(os.hostname(), 'explicit');
    });

    it('preserves SSH defaults on both platforms and ignores undefined overrides', () => {
        const runtime = createDevTunnelRuntime({ dataDir: 'data', getPort: () => 4000, homeDir: 'home', platform: 'win32', env: { ProgramData: 'program-data' } });
        expect(runtime.createPairings({ authorizedKeysPath: undefined, hostKeyDir: undefined, windowMs: 99 })).toBe(mocks.instance);
        expect(mocks.pairings).toHaveBeenLastCalledWith({ dataDir: 'data', authorizedKeysPath: path.join('home', '.ssh', 'authorized_keys'), hostKeyDir: path.join('program-data', 'ssh'), windowMs: 99 });
        runtime.createPairings({ dataDir: 'override', authorizedKeysPath: 'keys', hostKeyDir: 'host-keys' });
        expect(mocks.pairings).toHaveBeenLastCalledWith({ dataDir: 'override', authorizedKeysPath: 'keys', hostKeyDir: 'host-keys' });
        createDevTunnelRuntime({ dataDir: 'posix', getPort: () => 1, platform: 'linux' }).createPairings();
        expect(mocks.pairings).toHaveBeenLastCalledWith({ dataDir: 'posix', authorizedKeysPath: path.join(os.homedir(), '.ssh', 'authorized_keys'), hostKeyDir: '/etc/ssh' });
    });

    it('preserves native default environment, expiry and phone-token fallback policy and logging', async () => {
        const runtime = createDevTunnelRuntime({ dataDir: 'data', getPort: () => 4000 });
        expect(await runtime.mintTunnelAccess()).toEqual({ url: URL, token: 'token', expiresAt: new Date(123) });
        expect(mocks.mint).toHaveBeenCalledWith({ dataDir: 'data', port: 4000 });
        const phonePort = { ensure: vi.fn().mockResolvedValue(4100) };
        const log = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
        expect(await runtime.mintTunnelAccess(phonePort)).toEqual({ url: URL, token: 'phone', expiresAt: new Date(456) });
        expect(mocks.phone).toHaveBeenLastCalledWith({ dataDir: 'data', port: 4000, phonePort: 4100, allowTunnelFallback: true });
        expect(log).not.toHaveBeenCalled();
        mocks.phone.mockResolvedValue({ url: URL, token: 'phone', expiresAtMs: 456, scope: 'tunnel', fallbackReason: 'unsupported' });
        await runtime.mintTunnelAccess(phonePort);
        expect(log).toHaveBeenCalledWith('[devices] phone port token unavailable (unsupported); handed out a tunnel-wide token\n');
    });

    it('uses only the explicit custom adapter and keeps independent environment snapshots unmodified', async () => {
        const profile = customProfile(), env = { SAMPLE_TUNNEL_ID: 'first', OMITTED: undefined };
        const pairingAdapters = customAdapters();
        const first = createDevTunnelRuntime({ profile, pairingAdapters, dataDir: 'one', getPort: () => 4000, env });
        env.SAMPLE_TUNNEL_ID = 'second';
        const second = createDevTunnelRuntime({ profile, pairingAdapters, dataDir: 'two', getPort: () => 5000, env });
        expect(first.createPairings()).toBe(mocks.instance);
        const phonePort = { ensure: vi.fn().mockResolvedValue(4100) };
        await expect(first.mintTunnelAccess(phonePort)).resolves.toMatchObject({ token: 'sample' });
        await second.mintTunnelAccess();
        const calls = vi.mocked(pairingAdapters.sample.mintAccess).mock.calls;
        expect(calls[0][0]).toMatchObject({ dataDir: 'one', env: { SAMPLE_TUNNEL_ID: 'first' }, phonePort });
        expect(calls[0][0].getPort()).toBe(4000);
        expect(calls[1][0]).toMatchObject({ dataDir: 'two', env: { SAMPLE_TUNNEL_ID: 'second' } });
        expect(calls[1][0].getPort()).toBe(5000);
        expect(env).toEqual({ SAMPLE_TUNNEL_ID: 'second', OMITTED: undefined });
        expect(mocks.pairings).not.toHaveBeenCalled(); expect(mocks.mint).not.toHaveBeenCalled(); expect(mocks.phone).not.toHaveBeenCalled();
        const defaultRuntime = createDevTunnelRuntime({ dataDir: 'explicit-env', getPort: () => 4000, env });
        await defaultRuntime.mintTunnelAccess();
        expect(mocks.mint).toHaveBeenLastCalledWith({ dataDir: 'explicit-env', port: 4000, env: { SAMPLE_TUNNEL_ID: 'second' } });
    });

    it('propagates one resolver and runner to reads, reconciliation, hosting and the default probe', async () => {
        const profile = customProfile(), env = { PATH: 'sample-path', SAMPLE_CLI_SEC: '7', SAMPLE_URL_SEC: '8', SAMPLE_RESTART_HOURS: '9', SAMPLE_LIVE_SEC: '10' };
        const originalEnv = { ...process.env };
        const resolve = vi.spyOn(cli, 'resolveDevTunnelCliPath').mockReturnValue('sample-cli');
        const factory = vi.spyOn(host, 'createDevTunnelHostManager');
        const runner = vi.fn().mockResolvedValue(result);
        const runtime = createDevTunnelRuntime({ profile, pairingAdapters: customAdapters(), dataDir: 'data', getPort: () => 4000, env, homeDir: 'home', platform: 'linux', runner });
        expect(await runtime.readHttpPort('sample')).toBe(4000);
        expect(await runtime.readPublicUrl('sample', 4000)).toBe(URL);
        expect(resolve).toHaveBeenCalledWith({ env, homeDir: 'home', platform: 'linux', fallbackDirectory: profile.cliFallbackDirectory });
        mocks.core.devTunnelReconcileStep.mockReturnValueOnce({ args: ['create', 'sample'] }).mockReturnValueOnce({ result: { ok: true } });
        let emit!: (text: string) => void;
        const spawn = vi.fn(() => ({ pid: 1, onOutput: (fn: typeof emit) => { emit = fn; }, onExit: vi.fn(), kill: vi.fn() }));
        const timer = vi.fn(() => 1 as unknown as ReturnType<typeof setTimeout>);
        const manager = runtime.createHostManager({ spawn, setTimer: timer, clearTimer: vi.fn(), log: vi.fn() });
        try {
            const started = manager.start({ tunnelId: 'sample', port: 4000 });
            await flush(); emit(URL);
            expect((await started).status).toBe('online');
            manager.nudge('test'); await flush();
            expect(spawn).toHaveBeenCalledWith('sample-cli', 'sample');
            for (const args of [['port', 'list', 'sample'], ['create', 'sample'], ['show', 'sample']]) {
                expect(runner).toHaveBeenCalledWith('sample-cli', args);
            }
            expect(mocks.core.resolveDevTunnelDurationMs).toHaveBeenCalledWith('cli-timeout', '7');
            expect(mocks.core.resolveDevTunnelDurationMs).toHaveBeenCalledWith('url-timeout', '8');
            expect(mocks.core.resolveDevTunnelDurationMs).toHaveBeenCalledWith('restart-interval', '9');
            expect(mocks.core.resolveDevTunnelDurationMs).toHaveBeenCalledWith('liveness-interval', '10');
            expect(factory.mock.calls[0][0]?.spawn).toBe(spawn);
            expect(env).toEqual({ PATH: 'sample-path', SAMPLE_CLI_SEC: '7', SAMPLE_URL_SEC: '8', SAMPLE_RESTART_HOURS: '9', SAMPLE_LIVE_SEC: '10' });
            expect(process.env).toEqual(originalEnv);
        } finally { manager.dispose(); }
    });

    it('honors host dependency overrides and never rediscovers a missing scoped CLI', async () => {
        const runtime = createDevTunnelRuntime({ dataDir: 'data', getPort: () => 4000, cliPath: 'runtime-cli' });
        const factory = vi.spyOn(host, 'createDevTunnelHostManager');
        const deps = { ensureBinding: vi.fn(), resolveCliPath: () => 'override-cli', spawn: vi.fn(), probeHostConnections: vi.fn(), env: {}, urlTimeoutMs: 11, restartIntervalMs: 12, livenessIntervalMs: 13, probeTimeoutMs: 14, bindingTimeoutMs: 15 };
        const manager = runtime.createHostManager(deps);
        expect(factory).toHaveBeenLastCalledWith(expect.objectContaining(deps));
        manager.dispose();
        const resolve = vi.spyOn(cli, 'resolveDevTunnelCliPath').mockReturnValue(undefined);
        const scoped = createDevTunnelRuntime({ profile: customProfile(), pairingAdapters: customAdapters(), dataDir: 'data', getPort: () => 4000 });
        expect(await scoped.readPublicUrl('sample', 4000)).toBeUndefined();
        expect(await scoped.readHttpPort('sample')).toBeUndefined();
        expect(resolve).toHaveBeenCalledTimes(2);
    });

    it('reads live default environment but binds explicit CLI timeout environments', async () => {
        mocks.core.runDevTunnelCli.mockResolvedValue(result);
        const live = createDevTunnelRuntime({ dataDir: 'data', getPort: () => 4000, cliPath: 'cli' });
        vi.stubEnv('COC_DEVTUNNEL_CLI_TIMEOUT_SEC', '17'); await live.readHttpPort('sample');
        vi.stubEnv('COC_DEVTUNNEL_CLI_TIMEOUT_SEC', '18'); await live.readHttpPort('sample');
        expect(mocks.core.resolveDevTunnelDurationMs).toHaveBeenCalledWith('cli-timeout', '17');
        expect(mocks.core.resolveDevTunnelDurationMs).toHaveBeenCalledWith('cli-timeout', '18');
        expect(mocks.core.runDevTunnelCli).toHaveBeenCalledWith('cli', ['port', 'list', 'sample'], 1234);
        const env = { SAMPLE_CLI_SEC: '19', COC_DEVTUNNEL_CLI_TIMEOUT_SEC: '99' };
        const scoped = createDevTunnelRuntime({ profile: customProfile(), pairingAdapters: customAdapters(), dataDir: 'data', getPort: () => 4000, cliPath: 'cli', env });
        env.SAMPLE_CLI_SEC = '20'; await scoped.readHttpPort('sample');
        expect(mocks.core.resolveDevTunnelDurationMs).toHaveBeenLastCalledWith('cli-timeout', '19');
        expect(env).toEqual({ SAMPLE_CLI_SEC: '20', COC_DEVTUNNEL_CLI_TIMEOUT_SEC: '99' });
    });
});
