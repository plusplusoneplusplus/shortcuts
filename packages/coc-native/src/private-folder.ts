/** Folders that only this user can open (`rust/core/src/private_folder.rs`). */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** Makes `folder` and lets only this user open it, also when it is there already. */
export async function makePrivateFolder(folder: string): Promise<void> {
    const addon = loadNativeAddon() as Partial<typeof Bindings> | null;
    if (typeof addon?.makePrivateFolder !== 'function') {
        throw new NativeAddonLoadError(
            `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export makePrivateFolder.\n` +
                'Rebuild it with `npm run build:native -w packages/coc-native`.',
        );
    }
    await addon.makePrivateFolder(folder);
}
