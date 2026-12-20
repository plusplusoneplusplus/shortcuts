import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

const FUNCTIONS = [
    'forgeConnectorsParseHttpPortInfo', 'forgeConnectorsParseForwardedPort',
    'forgeConnectorsClassifyCommandError', 'forgeConnectorsLastStderrLine',
    'forgeConnectorsIsPermanentSshError', 'forgeConnectorsFormatDelay',
] as const;

export type NativeForgeConnectorsAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function isForgeConnectorsAddon(addon: unknown): addon is NativeForgeConnectorsAddon {
    const candidate = addon as NativeForgeConnectorsAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

export function loadNativeForgeConnectors(): NativeForgeConnectorsAddon {
    const addon = loadNativeAddon();
    if (isForgeConnectorsAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the forge connectors capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeForgeConnectorsStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isForgeConnectorsAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing forge connectors capability' };
}

export type ForgeConnectorsPortInfo =
    | { port: number; publicUrl?: string }
    | { error: 'zero-http-ports' | 'multiple-http-ports' | 'unparsable-output'; message: string };

/** The single HTTP port of `devtunnel port list` output, or the forge error code and message. */
export function forgeConnectorsParseHttpPortInfo(output: string): ForgeConnectorsPortInfo {
    const parsed = JSON.parse(loadNativeForgeConnectors().forgeConnectorsParseHttpPortInfo(output));
    return 'error' in parsed ? parsed : { port: parsed.port, publicUrl: parsed.publicUrl ?? undefined };
}

export function forgeConnectorsParseForwardedPort(output: string, hostPort: number): number | undefined {
    return loadNativeForgeConnectors().forgeConnectorsParseForwardedPort(output, hostPort) ?? undefined;
}

export function forgeConnectorsClassifyCommandError(
    code: string | undefined, message: string, stdout: string, stderr: string,
): string {
    return loadNativeForgeConnectors().forgeConnectorsClassifyCommandError(code, message, stdout, stderr);
}

export function forgeConnectorsLastStderrLine(text: string): string | undefined {
    return loadNativeForgeConnectors().forgeConnectorsLastStderrLine(text) ?? undefined;
}

export function forgeConnectorsIsPermanentSshError(text: string): boolean {
    return loadNativeForgeConnectors().forgeConnectorsIsPermanentSshError(text);
}

export function forgeConnectorsFormatDelay(ms: number): string {
    return loadNativeForgeConnectors().forgeConnectorsFormatDelay(ms);
}
