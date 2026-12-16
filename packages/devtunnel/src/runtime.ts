import * as os from 'os';
import * as path from 'path';
import type { PairingOptions, Pairings } from '@plusplusoneplusplus/coc-native';
import {
    createDevTunnelCliRunner, defaultDevTunnelMessage, ensureDevTunnelHttpBinding, readDevTunnelHttpPort,
    resolveDevTunnelCliPath, type DevTunnelCliRunner,
} from './cli';
import {
    defaultDevTunnelConfig, defaultTunnelId, readDevTunnelConfig, setDevTunnelEnabled,
    setDevTunnelId, setDevTunnelPublicUrl, type DevTunnelConfig, type DevTunnelConfigStore,
} from './config';
import {
    createDevTunnelHostManager, probeDevTunnelHostConnections, readDevTunnelPublicUrl,
    type DevTunnelHostManager, type DevTunnelHostManagerDeps,
} from './host';
import type { DevTunnelPairingAdapter, DevTunnelPairingContext, DevTunnelProfile, TunnelAccess } from './profile';
import { COC_DEVTUNNEL_PROFILE } from './profiles/coc';
import { COC_PAIRING_ADAPTER } from './capabilities/coc';
import { TEAPOT_PAIRING_ADAPTER } from './capabilities/teapot';
import { selectDevTunnelProfile } from './profile-loader';

export interface DevTunnelRuntimeOptions {
    profile?: DevTunnelProfile;
    profileFile?: string;
    /** Trusted host registrations; profile files can select names, never import code. */
    pairingAdapters?: Readonly<Record<string, DevTunnelPairingAdapter>>;
    dataDir: string | (() => string);
    getPort: () => number | undefined;
    store?: DevTunnelConfigStore;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    platform?: NodeJS.Platform;
    cliPath?: string;
    runner?: DevTunnelCliRunner;
    getHostedTunnel?: DevTunnelPairingContext['getHostedTunnel'];
}

export interface DevTunnelRuntime {
    readConfig(): DevTunnelConfig;
    defaultConfig(): DevTunnelConfig;
    setEnabled(enabled: boolean): DevTunnelConfig;
    setTunnelId(tunnelId: string): DevTunnelConfig;
    setPublicUrl(publicUrl: string): DevTunnelConfig;
    defaultTunnelId(): string;
    readHttpPort(tunnelId: string): Promise<number | undefined>;
    readPublicUrl(tunnelId: string, port: number): Promise<string | undefined>;
    createHostManager(deps?: DevTunnelHostManagerDeps): DevTunnelHostManager;
    createPairings(overrides?: Partial<PairingOptions>): Pairings;
    mintTunnelAccess(phonePort?: DevTunnelPairingContext['phonePort']): Promise<TunnelAccess>;
}

/** Compose the existing store, CLI and host core without loading the native addon. */
export function createDevTunnelRuntime(options: DevTunnelRuntimeOptions): DevTunnelRuntime {
    const profile = selectDevTunnelProfile(options);
    const adapters: Readonly<Record<string, DevTunnelPairingAdapter>> = options.pairingAdapters ?? { coc: COC_PAIRING_ADAPTER, teapot: TEAPOT_PAIRING_ADAPTER };
    const adapter = Object.hasOwn(adapters, profile.pairing.capability) ? adapters[profile.pairing.capability] : undefined;
    if (!adapter || typeof adapter.create !== 'function' || typeof adapter.mintAccess !== 'function') {
        throw new Error('Unsupported Dev Tunnel pairing capability');
    }
    adapter.validate?.(profile);
    const store: DevTunnelConfigStore = {
        ...options.store,
        fileName: options.store?.fileName ?? profile.preferenceFileName,
        defaultSuffix: options.store?.defaultSuffix ?? profile.defaultTunnelSuffix,
    };
    const suppliedEnv = options.env === undefined ? undefined : { ...options.env };
    const environment = () => suppliedEnv ?? process.env;
    const dataDir = () => typeof options.dataDir === 'function' ? options.dataDir() : options.dataDir;
    // Existing native duration helpers use the original names; profile names are
    // translated on a fresh object, never on a caller's or the process environment.
    const timingEnv = (): NodeJS.ProcessEnv => {
        const env = environment();
        const mapped = { ...env };
        for (const key of ['cliTimeout', 'urlTimeout', 'restartInterval', 'livenessInterval'] as const) {
            mapped[COC_DEVTUNNEL_PROFILE.environment[key]] = env[profile.environment[key]];
        }
        return mapped;
    };
    const runner: DevTunnelCliRunner = options.runner ?? ((cliPath, args) => createDevTunnelCliRunner(timingEnv())(cliPath, args));
    const resolveCliPath = () => options.cliPath ?? resolveDevTunnelCliPath({
        env: environment(), homeDir: options.homeDir, platform: options.platform,
        fallbackDirectory: profile.cliFallbackDirectory,
    });

    return {
        readConfig: () => readDevTunnelConfig(dataDir(), store),
        defaultConfig: () => defaultDevTunnelConfig(undefined, store.defaultSuffix),
        setEnabled: enabled => setDevTunnelEnabled(dataDir(), enabled, store),
        setTunnelId: tunnelId => setDevTunnelId(dataDir(), tunnelId, store),
        setPublicUrl: publicUrl => setDevTunnelPublicUrl(dataDir(), publicUrl, store),
        defaultTunnelId: () => defaultTunnelId(undefined, store.defaultSuffix),
        readHttpPort(tunnelId) {
            const cliPath = resolveCliPath();
            return cliPath ? readDevTunnelHttpPort({ tunnelId, cliPath, runner }) : Promise.resolve(undefined);
        },
        readPublicUrl(tunnelId, port) {
            const cliPath = resolveCliPath();
            return cliPath ? readDevTunnelPublicUrl({ tunnelId, port, cliPath, runner }) : Promise.resolve(undefined);
        },
        createHostManager(deps = {}) {
            const resolve = deps.resolveCliPath ?? resolveCliPath;
            return createDevTunnelHostManager({
                ...deps,
                // deps.env remains the existing host timing override. Configure the
                // runtime env instead when CLI runner timeouts must match it too.
                env: deps.env ?? timingEnv(),
                resolveCliPath: resolve,
                ensureBinding: deps.ensureBinding ?? (opts => {
                    const cliPath = resolve();
                    return cliPath ? ensureDevTunnelHttpBinding({ ...opts, cliPath, runner }) : Promise.resolve({
                        ok: false, category: 'cli-missing', message: defaultDevTunnelMessage('cli-missing'),
                    });
                }),
                probeHostConnections: deps.probeHostConnections ?? (opts => probeDevTunnelHostConnections(opts.cliPath, opts.tunnelId, runner)),
            });
        },
        createPairings(overrides = {}) {
            return adapter.create({
                ...overrides,
                dataDir: overrides.dataDir ?? dataDir(),
                authorizedKeysPath: overrides.authorizedKeysPath ?? path.join(options.homeDir ?? os.homedir(), '.ssh', 'authorized_keys'),
                hostKeyDir: overrides.hostKeyDir ?? ((options.platform ?? process.platform) === 'win32'
                    ? path.join(environment().ProgramData ?? 'C:\\ProgramData', 'ssh') : '/etc/ssh'),
            });
        },
        mintTunnelAccess(phonePort) {
            return adapter.mintAccess({
                profile, dataDir: dataDir(), env: environment(), phonePort,
                resolveCliPath, runner, getHostedTunnel: options.getHostedTunnel,
                getPort: () => {
                    const port = options.getPort();
                    if (port === undefined) { throw new Error('The server port is not available'); }
                    return port;
                },
            });
        },
    };
}
