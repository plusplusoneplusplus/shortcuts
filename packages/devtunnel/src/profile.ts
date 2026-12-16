import type { PairingOptions, Pairings } from '@plusplusoneplusplus/coc-native';
import type { DevTunnelCliRunner } from './cli';

export interface TunnelAccess {
    url: string;
    token: string;
    expiresAt: Date;
}

export interface DevTunnelPairingContext {
    dataDir: string;
    getPort: () => number;
    phonePort?: { ensure(): Promise<number> };
    env: NodeJS.ProcessEnv;
    profile: DevTunnelProfile;
    /** Bound host CLI dependencies; no account or executable fallback outside this runtime. */
    resolveCliPath?: () => string | undefined;
    runner?: DevTunnelCliRunner;
    /** Live host-reported URL, when the caller owns the managed tunnel process. */
    getHostedTunnel?: () => { tunnelId: string; url: string; port: number } | undefined;
}

/** Executable adapters are supplied by the host, never imported from profile data. */
export interface DevTunnelPairingAdapter {
    /** Reject configuration the implementation cannot honor before startup has effects. */
    validate?(profile: DevTunnelProfile): void;
    create(options: PairingOptions): Pairings;
    mintAccess(context: DevTunnelPairingContext): Promise<TunnelAccess>;
}

export type DevTunnelPairingAdapters = Readonly<Record<string, DevTunnelPairingAdapter>>;

/** Serializable application configuration; capability names resolve in a host-owned registry. */
export interface DevTunnelProfile {
    readonly version: 1;
    readonly id: string;
    readonly preferenceFileName: string;
    readonly defaultTunnelSuffix: string;
    readonly cliFallbackDirectory: readonly string[];
    readonly environment: {
        readonly tunnelId: string;
        readonly tunnelUrl: string;
        readonly cliTimeout: string;
        readonly urlTimeout: string;
        readonly restartInterval: string;
        readonly livenessInterval: string;
    };
    readonly pairing: { readonly capability: string };
}

const ENVIRONMENT_KEYS = ['tunnelId', 'tunnelUrl', 'cliTimeout', 'urlTimeout', 'restartInterval', 'livenessInterval'] as const;
const PROFILE_KEYS = ['version', 'id', 'preferenceFileName', 'defaultTunnelSuffix', 'cliFallbackDirectory', 'environment', 'pairing'] as const;
const IDENTIFIER = /^[a-z][a-z0-9-]{0,63}$/;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function invalid(): never { throw new Error('Invalid Dev Tunnel profile.'); }

/** Snapshot own JSON data properties without invoking getters or accepting extra keys. */
function object(raw: unknown, keys: readonly string[]): Record<string, unknown> {
    if (raw === null || typeof raw !== 'object') { return invalid(); }
    const prototype = Object.getPrototypeOf(raw);
    if (prototype !== Object.prototype && prototype !== null) { return invalid(); }
    const ownKeys = Reflect.ownKeys(raw);
    if (ownKeys.length !== keys.length || ownKeys.some(key => typeof key !== 'string' || !keys.includes(key))) { return invalid(); }
    return Object.fromEntries(keys.map(key => {
        const descriptor = Object.getOwnPropertyDescriptor(raw, key);
        if (!descriptor?.enumerable || !('value' in descriptor)) { return invalid(); }
        return [key, descriptor.value];
    }));
}

function text(raw: unknown, maxLength: number): string {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > maxLength) { return invalid(); }
    return raw;
}

function identifier(raw: unknown): string {
    const value = text(raw, 64);
    if (!IDENTIFIER.test(value)) { return invalid(); }
    return value;
}

function basename(raw: unknown): string {
    const value = text(raw, 128);
    if (value === '.' || value === '..' || /[<>:"/\\|?*\x00-\x1f\x7f]/.test(value)
        || /^\s|\s$|\.$/.test(value) || WINDOWS_RESERVED.test(value)) { return invalid(); }
    return value;
}

function directory(raw: unknown): readonly string[] {
    if (!Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype || raw.length < 1 || raw.length > 16
        || Reflect.ownKeys(raw).length !== raw.length + 1) { return invalid(); }
    const segments: string[] = [];
    for (let index = 0; index < raw.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(raw, String(index));
        if (!descriptor?.enumerable || !('value' in descriptor)) { return invalid(); }
        segments.push(basename(descriptor.value));
    }
    return Object.freeze(segments);
}

/** Validate and copy data only. Registration of a capability is checked by the runtime. */
export function parseDevTunnelProfile(raw: unknown): DevTunnelProfile {
    try {
        const profile = object(raw, PROFILE_KEYS);
        if (profile.version !== 1) { return invalid(); }
        const suffix = text(profile.defaultTunnelSuffix, 63);
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(suffix)) { return invalid(); }
        const source = object(profile.environment, ENVIRONMENT_KEYS);
        const environment = Object.fromEntries(ENVIRONMENT_KEYS.map(key => {
            const name = text(source[key], 128);
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || name.toUpperCase() === 'PATH') { return invalid(); }
            return [key, name];
        })) as unknown as DevTunnelProfile['environment'];
        if (new Set(Object.values(environment).map(name => name.toUpperCase())).size !== ENVIRONMENT_KEYS.length) { return invalid(); }
        const pairing = object(profile.pairing, ['capability']);
        return Object.freeze({
            version: 1,
            id: identifier(profile.id),
            preferenceFileName: basename(profile.preferenceFileName),
            defaultTunnelSuffix: suffix,
            cliFallbackDirectory: directory(profile.cliFallbackDirectory),
            environment: Object.freeze(environment),
            pairing: Object.freeze({ capability: identifier(pairing.capability) }),
        });
    } catch {
        // Do not surface input values or errors from hostile accessors/proxies.
        return invalid();
    }
}
