/**
 * DevTunnel preference store (AC-01).
 *
 * The machine-global, opt-in DevTunnel exposure preference. It is persisted in a
 * dedicated versioned `desktop-devtunnel.json` under the shared `~/.coc` data dir
 * (never workspace- or repository-scoped) with three required fields —
 * `tunnelId`, `enabled`, and `version` — plus the optional `publicUrl` cache, all
 * written atomically (temp file + rename) so a crash mid-write can never leave a
 * half-written config behind.
 *
 * Semantics (AC-01):
 *   - Missing configuration means the feature is off (`enabled: false`).
 *   - Choosing **Start** persists `enabled: true`; **Stop** persists
 *     `enabled: false`; **Retry** does not change the enabled state.
 *   - The default tunnel ID is `<computer-name>-coc`, matching the PowerShell
 *     `config-devtunnel.ps1` default of `$env:COMPUTERNAME.ToLower()-coc`.
 *   - Malformed persisted content is surfaced as a {@link DevTunnelConfigError}
 *     rather than being silently treated as "off", so the caller can decide how
 *     to present it (AC-04) instead of masking a corrupted file.
 *
 * Like `update-check.ts` and `app-menu.ts`, this module imports NOTHING from
 * `electron`, so the config math stays unit-testable under plain Node. All
 * filesystem access flows through injectable seams so tests never touch disk.
 *
 * Validation, the default tunnel ID and the exact file bytes are Rust
 * (`coc-native`'s Dev Tunnels capability, `rust/core/src/devtunnel/config.rs`);
 * the filesystem calls and their seams stay here.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { canonicalDevTunnelPublicUrl } from './host';
import { native } from './native';
import type { NativeDevTunnelConfigParse } from '@plusplusoneplusplus/coc-native';

/** The on-disk schema version for `desktop-devtunnel.json`. */
export const DESKTOP_DEVTUNNEL_VERSION = 1;

/** The dedicated preference file name under the shared `~/.coc` data dir. */
export const DESKTOP_DEVTUNNEL_FILENAME = 'desktop-devtunnel.json';

/** The persisted, machine-global DevTunnel exposure preference. */
export interface DevTunnelConfig {
    /** The stable DevTunnel ID to host (e.g. `<computer-name>-coc`). */
    tunnelId: string;
    /** The feature gate — off by default; toggled by Start/Stop. */
    enabled: boolean;
    /** On-disk schema version, for future migrations. */
    version: number;
    /**
     * The persistent tunnel's public URL as last reported by the Dev Tunnels
     * service, in canonical `https://<code>-<port>.<cluster>.devtunnels.ms` form.
     * Dev Tunnels never derives the URL from the tunnel ID — the `<code>` label
     * is service-assigned — but it is stable for the life of the tunnel, so it is
     * cached here and offered by Copy Public URL even while the host is starting
     * or offline. Absent until the URL is first observed; cleared when the tunnel
     * ID changes. (Replaces the older `cluster`-only cache, which is ignored.)
     */
    publicUrl?: string;
}

/**
 * A malformed or unreadable `desktop-devtunnel.json`. Distinct from a *missing*
 * file (which is a valid "feature off" state), so callers can present a corrupt
 * config as an error rather than silently defaulting to off.
 */
export class DevTunnelConfigError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'DevTunnelConfigError';
    }
}

/** Injectable filesystem seams so the store is testable without touching disk. */
export interface DevTunnelConfigStore {
    readText?: (filePath: string) => string;
    writeText?: (filePath: string, data: string) => void;
    rename?: (from: string, to: string) => void;
    ensureDir?: (dir: string) => void;
    /**
     * The tunnel-ID suffix to use when generating a first-run (ENOENT) or
     * corrupt-file fallback config. Defaults to `'coc'`. Pass `'coccontainer'`
     * from the CoCContainer desktop so the two products never claim the same
     * default tunnel identity on the same machine.
     */
    defaultSuffix?: string;
    /** Profile-owned preference filename; existing callers retain the desktop file. */
    fileName?: string;
}

function configPath(dataDir: string, store: DevTunnelConfigStore): string {
    const fileName = store.fileName ?? DESKTOP_DEVTUNNEL_FILENAME;
    if (!fileName || fileName === '.' || fileName === '..' || /[\\/\x00]/.test(fileName)) {
        throw new DevTunnelConfigError('Dev tunnel preference filename must be a basename');
    }
    return path.join(dataDir, fileName);
}

/**
 * Derive the default tunnel ID `<computer-name>-<suffix>` from a machine name.
 *
 * The name is reduced to the leading host label (dropping any DNS domain),
 * lowercased, and stripped down to the `[a-z0-9-]` characters a DevTunnel ID
 * allows. This mirrors `config-devtunnel.ps1`'s `$env:COMPUTERNAME.ToLower()-coc`
 * while staying safe for the arbitrary values `os.hostname()` can return.
 *
 * The `suffix` parameter defaults to `'coc'` for the main CoC desktop and should
 * be `'coccontainer'` for CoCContainer so the two products never contend for the
 * same default tunnel identity on the same machine.
 */
export function defaultTunnelId(
    computerName: string = os.hostname(),
    suffix: string = 'coc',
): string {
    return native().defaultDevTunnelId(computerName ?? '', suffix);
}

/** The default, feature-off config for a machine with no saved preference. */
export function defaultDevTunnelConfig(
    computerName?: string,
    suffix?: string,
): DevTunnelConfig {
    return {
        tunnelId: defaultTunnelId(computerName, suffix),
        enabled: false,
        version: DESKTOP_DEVTUNNEL_VERSION,
    };
}

/**
 * Validate and normalize an arbitrary parsed value into a {@link DevTunnelConfig}.
 * Throws {@link DevTunnelConfigError} when a required field is missing or has the
 * wrong type, so a truncated or hand-edited file is rejected rather than partly
 * honored.
 */
export function parseDevTunnelConfig(raw: unknown): DevTunnelConfig {
    let json: string | undefined;
    try {
        json = JSON.stringify(raw);
    } catch {
        json = undefined;
    }
    return fromNative(native().parseDevTunnelConfigValue(json));
}

function fromNative(parsed: NativeDevTunnelConfigParse): DevTunnelConfig {
    if (parsed.error !== undefined || parsed.tunnelId === undefined || parsed.enabled === undefined || parsed.version === undefined) {
        throw new DevTunnelConfigError(parsed.error ?? `${DESKTOP_DEVTUNNEL_FILENAME} is not a JSON object`);
    }
    const config: DevTunnelConfig = { tunnelId: parsed.tunnelId, enabled: parsed.enabled, version: parsed.version };
    if (parsed.publicUrl) {
        config.publicUrl = parsed.publicUrl;
    }
    return config;
}

/**
 * Read the persisted preference.
 *
 *   - A *missing* file resolves to the default, feature-off config — this is the
 *     normal "never configured" state, not an error.
 *   - A file that exists but is unreadable, not valid JSON, or missing/mistyped
 *     fields throws {@link DevTunnelConfigError}.
 */
export function readDevTunnelConfig(
    dataDir: string,
    store: DevTunnelConfigStore = {},
): DevTunnelConfig {
    const readText = store.readText ?? ((p) => fs.readFileSync(p, 'utf8'));
    let text: string;
    try {
        text = readText(configPath(dataDir, store));
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            return defaultDevTunnelConfig(undefined, store.defaultSuffix);
        }
        throw new DevTunnelConfigError(
            `Failed to read ${DESKTOP_DEVTUNNEL_FILENAME}: ${(err as Error).message}`,
        );
    }
    return fromNative(native().parseDevTunnelConfigText(text));
}

/**
 * Lenient read used by the setters below: returns the current config, or the
 * default when the file is missing OR corrupt. A corrupt file must never wedge
 * Start/Stop/Configure — writing a fresh valid config recovers from it.
 */
function currentOrDefault(dataDir: string, store: DevTunnelConfigStore): DevTunnelConfig {
    try {
        return readDevTunnelConfig(dataDir, store);
    } catch {
        return defaultDevTunnelConfig(undefined, store.defaultSuffix);
    }
}

/**
 * Persist `config` atomically: write a sibling `*.tmp` then rename it over the
 * target, so a reader never observes a partially written file. The config is
 * validated first, so an invalid value is rejected before any file is touched.
 */
export function writeDevTunnelConfig(
    dataDir: string,
    config: DevTunnelConfig,
    store: DevTunnelConfigStore = {},
): void {
    const formatted = native().formatDevTunnelConfig(JSON.stringify(config));
    if (formatted.text === undefined) {
        throw new DevTunnelConfigError(formatted.error ?? `${DESKTOP_DEVTUNNEL_FILENAME} is not a JSON object`);
    }
    const ensureDir = store.ensureDir ?? ((d) => { fs.mkdirSync(d, { recursive: true }); });
    const writeText = store.writeText ?? ((p, data) => fs.writeFileSync(p, data));
    const rename = store.rename ?? ((from, to) => fs.renameSync(from, to));
    const finalPath = configPath(dataDir, store);
    ensureDir(dataDir);
    const tmpPath = `${finalPath}.tmp`;
    writeText(tmpPath, formatted.text);
    rename(tmpPath, finalPath);
}

/**
 * Persist the enabled flag (Start → `true`, Stop → `false`) while keeping the
 * current tunnel ID. Returns the persisted config.
 */
export function setDevTunnelEnabled(
    dataDir: string,
    enabled: boolean,
    store: DevTunnelConfigStore = {},
): DevTunnelConfig {
    const next: DevTunnelConfig = {
        ...currentOrDefault(dataDir, store),
        enabled,
        version: DESKTOP_DEVTUNNEL_VERSION,
    };
    writeDevTunnelConfig(dataDir, next, store);
    return next;
}

/**
 * Persist a new tunnel ID (from the Configure… modal Save) while preserving the
 * current enabled flag. Returns the persisted config. Throws when the ID is
 * blank.
 */
export function setDevTunnelId(
    dataDir: string,
    tunnelId: string,
    store: DevTunnelConfigStore = {},
): DevTunnelConfig {
    const trimmed = tunnelId.trim();
    if (!trimmed) {
        throw new DevTunnelConfigError('Tunnel ID cannot be empty');
    }
    const current = currentOrDefault(dataDir, store);
    const next: DevTunnelConfig = {
        ...current,
        tunnelId: trimmed,
        version: DESKTOP_DEVTUNNEL_VERSION,
    };
    // A different tunnel has a different service-assigned URL, so the cached
    // one stops being trustworthy the moment the ID changes.
    if (trimmed !== current.tunnelId) {
        delete next.publicUrl;
    }
    writeDevTunnelConfig(dataDir, next, store);
    return next;
}

/**
 * Cache the public URL the tunnel reported, preserving the tunnel ID and enabled
 * flag. The URL is stored in canonical `<code>-<port>` form. Returns the
 * persisted config. A URL that is not a Dev Tunnels web-forwarding URL is
 * rejected before anything is written, so a bad parse never corrupts the file.
 */
export function setDevTunnelPublicUrl(
    dataDir: string,
    publicUrl: string,
    store: DevTunnelConfigStore = {},
): DevTunnelConfig {
    const normalized = canonicalDevTunnelPublicUrl(publicUrl ?? '');
    if (!normalized) {
        throw new DevTunnelConfigError(`Invalid dev tunnel public URL "${publicUrl}"`);
    }
    const next: DevTunnelConfig = {
        ...currentOrDefault(dataDir, store),
        publicUrl: normalized,
        version: DESKTOP_DEVTUNNEL_VERSION,
    };
    writeDevTunnelConfig(dataDir, next, store);
    return next;
}
