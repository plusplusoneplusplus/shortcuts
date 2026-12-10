/**
 * CoC's settings for the app-neutral `@plusplusoneplusplus/devtunnel` library.
 *
 * The library has no app-specific defaults, so CoC passes its own: the
 * `desktop-devtunnel.json` preference file, the `<host>-coc` tunnel suffix, the
 * `~/.coc/bin` CLI fallback, and the `COC_DEVTUNNEL_*` env overrides that the
 * serve-loop scripts also read. Keeping them here keeps existing installs on the
 * same file, tunnel and env vars.
 */

import * as os from 'os';
import * as path from 'path';
import type { DevTunnelConfigStore, ResolveDevTunnelCliDeps } from '@plusplusoneplusplus/devtunnel';

/** The preference file CoC Desktop and CoCContainer have always used. */
export const COC_DEVTUNNEL_FILENAME = 'desktop-devtunnel.json';
/** Default tunnel suffix for CoC Desktop: `<host>-coc`. */
export const COC_TUNNEL_SUFFIX = 'coc';

/** CoC's preference-store options; `overrides` (e.g. CoCContainer's suffix, test seams) win. */
export function cocDevTunnelStore(overrides: DevTunnelConfigStore = {}): DevTunnelConfigStore {
    return { fileName: COC_DEVTUNNEL_FILENAME, defaultSuffix: COC_TUNNEL_SUFFIX, ...overrides };
}

/** Where CoC looks for the `devtunnel` CLI after PATH: `~/.coc/bin`. */
export function cocDevTunnelCliResolve(homeDir: string = os.homedir()): ResolveDevTunnelCliDeps {
    return { extraDirs: [path.join(homeDir, '.coc', 'bin')] };
}

const COC_ENV_TO_LIBRARY: Record<string, string> = {
    COC_DEVTUNNEL_URL_TIMEOUT: 'DEVTUNNEL_MANAGER_URL_TIMEOUT_SEC',
    COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC: 'DEVTUNNEL_MANAGER_LIVENESS_INTERVAL_SEC',
    COC_DEVTUNNEL_RESTART_INTERVAL_HOURS: 'DEVTUNNEL_MANAGER_RESTART_INTERVAL_HOURS',
};

/** `env` with each set `COC_DEVTUNNEL_*` override copied to the library's name. */
export function cocDevTunnelEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const out: NodeJS.ProcessEnv = { ...env };
    for (const [cocName, libraryName] of Object.entries(COC_ENV_TO_LIBRARY)) {
        if (env[cocName] !== undefined) {
            out[libraryName] = env[cocName];
        }
    }
    return out;
}
