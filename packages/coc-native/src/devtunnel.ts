/**
 * Microsoft Dev Tunnels management (`rust/core/src/devtunnel`), consumed by
 * `@plusplusoneplusplus/coc-native/devtunnel`. Its Node bridge executes Rust's
 * generation-scoped host effects with caller-supplied I/O seams.
 *
 * - `devTunnelReconcileStep` is the create / reuse / rebind reconciliation as a
 *   step machine: pass the results of the commands run so far and get the next
 *   `args` to run or the final `result`, so the caller chooses the runner.
 * - `runDevTunnelCli` runs one management command and never rejects.
 * - `NativeDevTunnelHost` is the long-lived `devtunnel host` child: output and
 *   exit through one callback, the exit last; `kill()` takes the whole tree.
 * - Config helpers take JSON text (`JSON.stringify(value)`) and return the
 *   validation error as data; `formatDevTunnelConfig` returns the file bytes.
 *
 * Every string index here is in JavaScript (UTF-16) terms.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

export type NativeDevTunnelCliResult = Bindings.DevTunnelCliResult;
export type NativeDevTunnelConfigureResult = Bindings.DevTunnelConfigureResult;
export type NativeDevTunnelConfigParse = Bindings.DevTunnelConfigParse;
export type NativeDevTunnelHostEvent = Bindings.DevTunnelHostEvent;
export type NativeDevTunnelPublicUrlParts = Bindings.DevTunnelPublicUrlParts;

/** The slice of the addon this capability needs. */
export interface NativeDevTunnelAddon {
    NativeDevTunnelHost: typeof Bindings.NativeDevTunnelHost;
    NativeDevTunnelHostManager: typeof Bindings.NativeDevTunnelHostManager;
    NativeDevTunnelHostRecovery: typeof Bindings.NativeDevTunnelHostRecovery;
    canonicalDevTunnelPublicUrl: typeof Bindings.canonicalDevTunnelPublicUrl;
    computeDevTunnelBackoffMs: typeof Bindings.computeDevTunnelBackoffMs;
    defaultDevTunnelId: typeof Bindings.defaultDevTunnelId;
    deriveDevTunnelPublicUrl: typeof Bindings.deriveDevTunnelPublicUrl;
    devTunnelCliCandidates: typeof Bindings.devTunnelCliCandidates;
    devTunnelErrorMessage: typeof Bindings.devTunnelErrorMessage;
    devTunnelPortListUrl: typeof Bindings.devTunnelPortListUrl;
    devTunnelReconcileStep: typeof Bindings.devTunnelReconcileStep;
    devTunnelSingleHttpPort: typeof Bindings.devTunnelSingleHttpPort;
    devTunnelUrlMatchesPort: typeof Bindings.devTunnelUrlMatchesPort;
    formatDevTunnelConfig: typeof Bindings.formatDevTunnelConfig;
    parseDevTunnelConfigText: typeof Bindings.parseDevTunnelConfigText;
    parseDevTunnelConfigValue: typeof Bindings.parseDevTunnelConfigValue;
    parseDevTunnelHostConnections: typeof Bindings.parseDevTunnelHostConnections;
    parseDevTunnelHttpPorts: typeof Bindings.parseDevTunnelHttpPorts;
    parseDevTunnelPublicUrl: typeof Bindings.parseDevTunnelPublicUrl;
    resolveDevTunnelDurationMs: typeof Bindings.resolveDevTunnelDurationMs;
    runDevTunnelCli: typeof Bindings.runDevTunnelCli;
    selectDevTunnelUrl: typeof Bindings.selectDevTunnelUrl;
}

const FUNCTIONS = [
    'canonicalDevTunnelPublicUrl',
    'computeDevTunnelBackoffMs',
    'defaultDevTunnelId',
    'deriveDevTunnelPublicUrl',
    'devTunnelCliCandidates',
    'devTunnelErrorMessage',
    'devTunnelPortListUrl',
    'devTunnelReconcileStep',
    'devTunnelSingleHttpPort',
    'devTunnelUrlMatchesPort',
    'formatDevTunnelConfig',
    'parseDevTunnelConfigText',
    'parseDevTunnelConfigValue',
    'parseDevTunnelHostConnections',
    'parseDevTunnelHttpPorts',
    'parseDevTunnelPublicUrl',
    'resolveDevTunnelDurationMs',
    'runDevTunnelCli',
    'selectDevTunnelUrl',
] as const satisfies ReadonlyArray<keyof NativeDevTunnelAddon>;

function isDevTunnelAddon(addon: unknown): addon is NativeDevTunnelAddon {
    const candidate = addon as Partial<NativeDevTunnelAddon> | null;
    return (
        typeof candidate?.NativeDevTunnelHost === 'function' &&
        typeof candidate.NativeDevTunnelHost.prototype?.kill === 'function' &&
        typeof candidate.NativeDevTunnelHostManager === 'function' &&
        typeof candidate.NativeDevTunnelHostManager.prototype?.dispatch === 'function' &&
        typeof candidate.NativeDevTunnelHostRecovery === 'function' &&
        typeof candidate.NativeDevTunnelHostRecovery.prototype?.probeResult === 'function' &&
        FUNCTIONS.every(name => typeof candidate[name] === 'function')
    );
}

/** Required Dev Tunnels capability; a missing or stale addon is a hard error. */
export function loadNativeDevTunnel(): NativeDevTunnelAddon {
    const addon = loadNativeAddon();
    if (isDevTunnelAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Dev Tunnels capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeDevTunnelStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isDevTunnelAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: `${status.binaryPath} does not export the Dev Tunnels capability` };
}
