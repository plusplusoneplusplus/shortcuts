/**
 * Rust cores of the remote-server tunnel supervisors (`ssh -N`, `devtunnel
 * connect`) and their health-wait deadlines. The Node shells in packages/coc
 * spawn, poll and time; these own state, generations, backoff, error texts
 * and log lines.
 */
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

const CLASSES = ['NativeSshConnectorCore', 'NativeDevTunnelConnectorCore', 'NativeConnectorHealthWait'] as const;

export type NativeRemoteConnectorsAddon = Pick<typeof Bindings, typeof CLASSES[number]>;

export type {
    ConnectorEffect as RemoteConnectorEffect,
    SshConnectorCoreOptions,
    SshServerRef,
    SshConnectionState as NativeSshConnectionState,
    SshStep, SshAttempt, SshOutcome,
    DevTunnelConnectionState as NativeDevTunnelConnectionState,
    DevTunnelStep, DevTunnelPortList, DevTunnelFailure, DevTunnelOutcome, DevTunnelForward,
} from './native-bindings';

function isRemoteConnectorsAddon(addon: unknown): addon is NativeRemoteConnectorsAddon {
    const candidate = addon as NativeRemoteConnectorsAddon | null;
    return !!candidate && CLASSES.every(name => typeof candidate[name] === 'function');
}

export function loadNativeRemoteConnectors(): NativeRemoteConnectorsAddon {
    const addon = loadNativeAddon();
    if (isRemoteConnectorsAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the remote connectors capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeRemoteConnectorsStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isRemoteConnectorsAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing remote connectors capability' };
}

export type SshConnectorCore = InstanceType<NativeRemoteConnectorsAddon['NativeSshConnectorCore']>;
export type DevTunnelConnectorCore = InstanceType<NativeRemoteConnectorsAddon['NativeDevTunnelConnectorCore']>;
export type ConnectorHealthWait = InstanceType<NativeRemoteConnectorsAddon['NativeConnectorHealthWait']>;

export function createSshConnectorCore(options: Bindings.SshConnectorCoreOptions): SshConnectorCore {
    return new (loadNativeRemoteConnectors().NativeSshConnectorCore)(options);
}

export function createDevTunnelConnectorCore(): DevTunnelConnectorCore {
    return new (loadNativeRemoteConnectors().NativeDevTunnelConnectorCore)();
}

export function createConnectorHealthWait(label: string, timeoutMs: number, requestTimeoutMs: number, now: number): ConnectorHealthWait {
    return new (loadNativeRemoteConnectors().NativeConnectorHealthWait)(label, timeoutMs, requestTimeoutMs, now);
}
