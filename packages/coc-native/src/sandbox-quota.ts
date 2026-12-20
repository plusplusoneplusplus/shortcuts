import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

const FUNCTIONS = ['sandboxRepoLimits'] as const;

export type NativeSandboxQuotaAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;
export type NativeSandboxRepoLimit = Bindings.NativeSandboxRepoLimit;

function isSandboxQuotaAddon(addon: unknown): addon is NativeSandboxQuotaAddon {
    const candidate = addon as NativeSandboxQuotaAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

export function loadNativeSandboxQuota(): NativeSandboxQuotaAddon {
    const addon = loadNativeAddon();
    if (isSandboxQuotaAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the sandbox quota capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeSandboxQuotaStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isSandboxQuotaAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing sandbox quota capability' };
}

export function sandboxRepoLimits(text: string): NativeSandboxRepoLimit[] {
    return loadNativeSandboxQuota().sandboxRepoLimits(text);
}
