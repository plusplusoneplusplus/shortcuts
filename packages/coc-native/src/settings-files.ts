/**
 * Changes to the settings files: `config.yaml` and the `preferences.json`
 * files. Anyone may read them directly: a write replaces a file atomically
 * and nothing is cached. The writes are the store owner's (`settings` in
 * `store-owner.ts`), this process or `coc-server` over the internal channel
 * (`rust/core/src/settings_files.rs`).
 */

import * as fs from 'node:fs';

import { internalChannel } from './internal-channel';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { storeOwner } from './store-owner';

function loadSwap(): typeof Bindings.swapSettingsFile {
    const addon = loadNativeAddon() as { swapSettingsFile?: typeof Bindings.swapSettingsFile } | null;
    if (typeof addon?.swapSettingsFile === 'function') {return addon.swapSettingsFile;}
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export settings file writes.\n` +
        'Rebuild it with `npm run build:native:core -w packages/coc-native`.',
    );
}

/** How often a change is computed again when other writes keep getting in first. */
const MAX_ATTEMPTS = 20;

/**
 * Replace a settings file with what `change` makes of its text (`undefined`:
 * there is no file). The file is written only if it still holds that text;
 * else `change` runs again on the new one, so no change undoes another.
 */
export async function changeSettingsFile(filePath: string, change: (text: string | undefined) => string): Promise<void> {
    const remote = storeOwner('settings') === 'server';
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const expected = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8') : undefined;
        const content = change(expected);
        const written = remote
            ? await internalChannel().call<boolean>('settings', 'swap', { filePath, expected, content })
            : loadSwap()(filePath, expected, content);
        if (written) {return;}
    }
    throw new Error(`${filePath} kept changing, so it was not saved`);
}
