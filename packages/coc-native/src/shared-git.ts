import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

export type CanonicalOriginInput = Bindings.CanonicalOriginInput;
export type CanonicalOriginIdentity = Bindings.CanonicalOriginIdentity;
export type CanonicalOriginProvider = CanonicalOriginIdentity['provider'];
export type RepoIdentityInput = Bindings.RepoIdentityInput;
export type RepoIdentity = Bindings.RepoIdentity;

const FUNCTIONS = [
    'normalizeRemoteUrl', 'normalizeRemoteUrlForHash', 'computeRemoteHash',
    'resolveCanonicalOrigin', 'resolveCanonicalOriginId', 'resolveRepoIdentity',
    'isSameNormalizedOrigin', 'isSameRepoClone',
] as const;

export type NativeSharedGitAddon = Pick<typeof Bindings, typeof FUNCTIONS[number]>;

function isSharedGitAddon(addon: unknown): addon is NativeSharedGitAddon {
    const candidate = addon as NativeSharedGitAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

export function loadNativeSharedGit(): NativeSharedGitAddon {
    const addon = loadNativeAddon();
    if (isSharedGitAddon(addon)) return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the shared Git capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export function nativeSharedGitStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded || isSharedGitAddon(loadNativeAddon())) return status;
    return { loaded: false, binaryPath: status.binaryPath, reason: 'Missing shared Git capability' };
}

export function normalizeRemoteUrl(raw: string): string {
    const addon = loadNativeSharedGit();
    // Preserve the browser helper's non-string guard without hiding addon failures.
    return typeof raw === 'string' ? addon.normalizeRemoteUrl(raw) : '';
}

export function normalizeRemoteUrlForHash(raw: string): string {
    return loadNativeSharedGit().normalizeRemoteUrlForHash(raw);
}

export function computeRemoteHash(raw: string): string {
    return loadNativeSharedGit().computeRemoteHash(raw);
}

export function resolveCanonicalOrigin(input: CanonicalOriginInput): CanonicalOriginIdentity {
    return loadNativeSharedGit().resolveCanonicalOrigin(input);
}

export function resolveCanonicalOriginId(input: CanonicalOriginInput): string {
    return loadNativeSharedGit().resolveCanonicalOriginId(input);
}

export function resolveRepoIdentity(input: RepoIdentityInput | null | undefined): RepoIdentity {
    return loadNativeSharedGit().resolveRepoIdentity(input);
}

export function isSameNormalizedOrigin(a: string | null | undefined, b: string | null | undefined): boolean {
    return loadNativeSharedGit().isSameNormalizedOrigin(a, b);
}

export function isSameRepoClone(source: RepoIdentity, target: RepoIdentity): boolean {
    return loadNativeSharedGit().isSameRepoClone(source, target);
}
