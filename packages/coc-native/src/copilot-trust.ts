/**
 * What CoC reads and changes in the Copilot CLI's config, run natively
 * (`rust/core/src/copilot/{trusted_folders,stored_token}.rs`). coc's agent
 * `trusted-folder.ts` picks the config path and logs.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type CopilotFolderTrust = Bindings.CopilotFolderTrust;

/** The slice of the addon this capability needs. */
export interface NativeCopilotTrustAddon {
    stripJsoncComments: typeof Bindings.stripJsoncComments;
    copilotStoredToken: typeof Bindings.copilotStoredToken;
    normalizeCopilotTrustedFolder: typeof Bindings.normalizeCopilotTrustedFolder;
    isCopilotFolderTrusted: typeof Bindings.isCopilotFolderTrusted;
    ensureCopilotFolderTrusted: typeof Bindings.ensureCopilotFolderTrusted;
}

function isCopilotTrustAddon(addon: unknown): addon is NativeCopilotTrustAddon {
    const candidate = addon as Partial<NativeCopilotTrustAddon> | null;
    return typeof candidate?.stripJsoncComments === 'function'
        && typeof candidate.copilotStoredToken === 'function'
        && typeof candidate.normalizeCopilotTrustedFolder === 'function'
        && typeof candidate.isCopilotFolderTrusted === 'function'
        && typeof candidate.ensureCopilotFolderTrusted === 'function';
}

let cached: NativeCopilotTrustAddon | undefined;

/** Required Copilot trusted-folder capability; a missing or stale addon is a hard error. */
export function loadNativeCopilotTrust(): NativeCopilotTrustAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isCopilotTrustAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Copilot trusted folders capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}
