import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

const FUNCTIONS = ['sandboxSlugifyBranchComponent', 'sandboxBuildWorktreeBranch', 'sandboxMatchesCopyPattern'] as const;

export type NativeSandboxNamesAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function isSandboxNamesAddon(addon: unknown): addon is NativeSandboxNamesAddon {
    const candidate = addon as NativeSandboxNamesAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

function loadNativeSandboxNames(): NativeSandboxNamesAddon {
    const addon = loadNativeAddon();
    if (isSandboxNamesAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the sandbox names capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function sandboxSlugifyBranchComponent(input: string | undefined): string {
    return loadNativeSandboxNames().sandboxSlugifyBranchComponent(input ?? '');
}

export function sandboxBuildWorktreeBranch(slug: string | undefined, id: string): string {
    return loadNativeSandboxNames().sandboxBuildWorktreeBranch(slug ?? '', id);
}

export function sandboxMatchesCopyPattern(relPath: string, pattern: string): boolean {
    return loadNativeSandboxNames().sandboxMatchesCopyPattern(relPath, pattern);
}
