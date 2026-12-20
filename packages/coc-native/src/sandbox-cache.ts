import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

const FUNCTIONS = ['sandboxRepoKey', 'sandboxCloneSlug', 'sandboxListClones', 'sandboxCloneBytes'] as const;

export type NativeSandboxCacheAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function isSandboxCacheAddon(addon: unknown): addon is NativeSandboxCacheAddon {
    const candidate = addon as NativeSandboxCacheAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

export function loadNativeSandboxCache(): NativeSandboxCacheAddon {
    const addon = loadNativeAddon();
    if (isSandboxCacheAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the sandbox cache capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeSandboxCacheStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isSandboxCacheAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing sandbox cache capability' };
}

export function sandboxRepoKey(host: string, segments: readonly string[]): string {
    return loadNativeSandboxCache().sandboxRepoKey(host, [...segments]);
}

export function sandboxCloneSlug(name: string, key: string): string {
    return loadNativeSandboxCache().sandboxCloneSlug(name, key);
}

export function sandboxListClones(root: string): Promise<string[]> {
    return loadNativeSandboxCache().sandboxListClones(root);
}

export function sandboxCloneBytes(root: string): Promise<number> {
    return loadNativeSandboxCache().sandboxCloneBytes(root);
}
