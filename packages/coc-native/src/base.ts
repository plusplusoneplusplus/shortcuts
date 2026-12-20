import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import { BASE_FUNCTIONS } from './generated-base-functions';
import type * as Bindings from './native-bindings';

export type NativeBaseAddon = Pick<typeof Bindings, typeof BASE_FUNCTIONS[number]>;

/** Require the complete coc-base capability, including path and workspace helpers. */
export function loadNativeBase(): NativeBaseAddon {
    const addon = loadNativeAddon();
    const candidate = addon as NativeBaseAddon | null;
    if (candidate && BASE_FUNCTIONS.every(name => typeof candidate[name] === 'function')) return candidate;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the coc-base capability.\n` +
        'Rebuild it with `npm run build:native:core -w packages/coc-native`.',
    );
}
