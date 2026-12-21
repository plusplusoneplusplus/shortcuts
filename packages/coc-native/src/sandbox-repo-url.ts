import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

const FUNCTIONS = ['sandboxParseRepoUrl'] as const;

export type NativeSandboxRepoUrlAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;
export type ParsedRepoUrl = Bindings.NativeSandboxParsedRepoUrl;
export type SandboxRepoUrlParseResult =
    | { ok: true; value: ParsedRepoUrl }
    | { ok: false; error: string };

function isSandboxRepoUrlAddon(addon: unknown): addon is NativeSandboxRepoUrlAddon {
    const candidate = addon as NativeSandboxRepoUrlAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

function loadNativeSandboxRepoUrl(): NativeSandboxRepoUrlAddon {
    const addon = loadNativeAddon();
    if (isSandboxRepoUrlAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the sandbox repo URL capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function sandboxParseRepoUrl(input: unknown): SandboxRepoUrlParseResult {
    if (typeof input !== 'string') return { ok: false, error: 'repo url is required' };
    const result = loadNativeSandboxRepoUrl().sandboxParseRepoUrl(input);
    if (result.ok && result.value) return { ok: true, value: result.value };
    if (!result.ok && typeof result.error === 'string') return { ok: false, error: result.error };
    throw new Error('Invalid result from native sandbox repo URL parser');
}
