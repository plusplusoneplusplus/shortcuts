/**
 * Resolves the native addon from disk.
 *
 * Knows how to find and load the binary, and nothing about what the binary can
 * do: capability modules ask for their own exports off the loaded module, so a
 * new capability needs no change here.
 *
 * Resolution order:
 *   1. `COC_NATIVE_PATH`, for tests and unusual packaging.
 *   2. a locally built binary next to this package (`npm run build:native`).
 *   3. a CI/release binary in `prebuilt/<triple>/`.
 *   4. nothing — which is a fatal {@link NativeAddonLoadError}.
 *
 * The addon is required, not optional, and there is no way to turn it off: a
 * binary that is missing or will not load is a packaging or build failure, and
 * failing loudly at first use beats silently serving a slower, subtly
 * different implementation for the life of the process.
 */

import * as fs from 'fs';
import * as path from 'path';

import type { NativeAddon, NativeAddonStatus } from './types';
import { packageRootFrom } from './package-root';

/** Package root — one level above the compiled `dist/`. */
const PACKAGE_ROOT = packageRootFrom(__dirname);

/** Triples the release workflow publishes a prebuilt binary for. */
const RELEASED_TRIPLES = [
    'linux-x64-gnu',
    'linux-arm64-gnu',
    'darwin-arm64',
    'darwin-x64',
    'win32-x64-msvc',
    'win32-arm64-msvc',
] as const;

/** Raised when the addon is required but cannot be loaded. */
export class NativeAddonLoadError extends Error {
    override readonly name = 'NativeAddonLoadError';

    constructor(message: string, options?: { cause?: unknown }) {
        super(message, options);
    }

    /**
     * The SDK wrappers (auth-sdk, messaging-sdk) raise their own class of the
     * same name for the same failure. `instanceof` here matches those too, so
     * callers handle a missing binary or capability one way whichever package
     * it came from.
     */
    static [Symbol.hasInstance](value: unknown): boolean {
        return value instanceof Error && value.name === 'NativeAddonLoadError';
    }
}

/** Platform/arch/abi triple used in binary file names. */
export function nativeTriple(platform: string = process.platform, arch: string = process.arch): string {
    if (platform === 'linux') return `linux-${arch}-gnu`;
    if (platform === 'win32') return `win32-${arch}-msvc`;
    return `${platform}-${arch}`;
}

/** Binary file name for a platform/arch. */
export function nativeBinaryName(platform: string = process.platform, arch: string = process.arch): string {
    return `coc-native.${nativeTriple(platform, arch)}.node`;
}

/** File name of the SDK addon (auth, Teams, WhatsApp bindings) for a platform/arch. */
export function sdksBinaryName(platform: string = process.platform, arch: string = process.arch): string {
    return `coc-native-sdks.${nativeTriple(platform, arch)}.node`;
}

/** Every path the loader will try, in order. */
export function nativeBinaryCandidates(
    packageRoot: string = PACKAGE_ROOT,
    platform: string = process.platform,
    arch: string = process.arch,
): string[] {
    const name = nativeBinaryName(platform, arch);
    const triple = nativeTriple(platform, arch);
    return [
        path.join(packageRoot, name),
        path.join(packageRoot, 'prebuilt', triple, name),
        path.join(packageRoot, 'prebuilt', triple, 'coc-native.node'),
    ];
}

/** Every path the SDK addon loader will try, in order. */
export function sdksBinaryCandidates(
    packageRoot: string = PACKAGE_ROOT,
    platform: string = process.platform,
    arch: string = process.arch,
): string[] {
    const name = sdksBinaryName(platform, arch);
    return [path.join(packageRoot, name), path.join(packageRoot, 'prebuilt', nativeTriple(platform, arch), name)];
}

/**
 * The actionable half of a load failure: what was expected, what was tried and
 * what the reader should do about it.
 */
function remedy(triple: string): string {
    const released = (RELEASED_TRIPLES as readonly string[]).includes(triple);
    const build =
        'Build it with `npm run build:native -w packages/coc-native` (needs a Rust toolchain)';
    const platformNote = released
        ? 'A prebuilt binary is published for this platform, so this is a packaging or install problem.'
        : `No prebuilt binary is published for ${triple} — the released triples are ${RELEASED_TRIPLES.join(', ')}.`;
    return `${platformNote}\n${build}.`;
}

/** A load failure phrased for whoever has to fix it. */
function failure(
    summary: string,
    tried: string[],
    cause?: unknown,
): { addon: null; status: NativeAddonStatus; error: NativeAddonLoadError } {
    const triple = nativeTriple();
    const causeText = cause instanceof Error ? `\nCaused by: ${cause.message}` : '';
    const message =
        `@plusplusoneplusplus/coc-native: ${summary}\n` +
        `Expected the ${triple} binary at one of:\n` +
        tried.map(candidate => `  - ${candidate}`).join('\n') +
        `\n${remedy(triple)}${causeText}`;
    return {
        addon: null,
        status: { loaded: false, reason: summary },
        error: new NativeAddonLoadError(message, cause === undefined ? undefined : { cause }),
    };
}

/**
 * A resolved addon, or a recorded failure. The two are exclusive: every path
 * that leaves `addon` null carries the error {@link loadNativeAddon} throws.
 */
type Resolution =
    | { addon: NativeAddon; status: NativeAddonStatus; error?: undefined }
    | { addon: null; status: NativeAddonStatus; error: NativeAddonLoadError };

let cached: Resolution | undefined;
let cachedSdks: Resolution | undefined;

/** Resolve the addon. Records failures rather than throwing, so status works. */
function resolveAddon(
    override: string | undefined = process.env.COC_NATIVE_PATH,
    defaults: () => string[] = () => nativeBinaryCandidates(),
): Resolution {
    const candidates = override ? [override] : defaults();

    for (const candidate of candidates) {
        if (!fs.existsSync(candidate)) continue;
        try {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const addon = require(candidate) as unknown;
            if (typeof addon !== 'object' || addon === null) {
                return failure(`${candidate} is not a native addon module`, candidates);
            }
            return { addon: addon as NativeAddon, status: { loaded: true, binaryPath: candidate } };
        } catch (err) {
            return failure(`failed to load ${candidate}`, candidates, err);
        }
    }

    return failure(`no native binary for ${nativeTriple()}`, candidates);
}

/**
 * The loaded addon.
 *
 * Throws {@link NativeAddonLoadError} when no binary could be loaded — there is
 * no opt-out and no `null` return. Cached, so the failure is raised identically
 * on every call.
 */
export function loadNativeAddon(): NativeAddon {
    cached ??= resolveAddon();
    if (cached.error) throw cached.error;
    return cached.addon;
}

/**
 * Whether the addon is usable, and why not when it is not.
 *
 * Never throws — this is the introspection path behind `/api/health`, which has
 * to be able to report a failed load rather than become one. `loaded: false`
 * means the addon is unavailable — a load failure that
 * {@link loadNativeAddon} would throw for. Cached.
 */
export function nativeAddonStatus(): NativeAddonStatus {
    cached ??= resolveAddon();
    return cached.status;
}

/**
 * The SDK addon (`coc-native-sdks`): the auth-sdk and messaging-sdk bindings,
 * built and cached apart from the main addon. `COC_NATIVE_SDKS_PATH` overrides
 * the location. Throws {@link NativeAddonLoadError}; cached.
 */
export function loadNativeSdksAddon(): NativeAddon {
    cachedSdks ??= resolveAddon(process.env.COC_NATIVE_SDKS_PATH, () => sdksBinaryCandidates());
    if (cachedSdks.error) throw cachedSdks.error;
    return cachedSdks.addon;
}

/** Whether the SDK addon is usable. Never throws; cached. */
export function nativeSdksAddonStatus(): NativeAddonStatus {
    cachedSdks ??= resolveAddon(process.env.COC_NATIVE_SDKS_PATH, () => sdksBinaryCandidates());
    return cachedSdks.status;
}

/** Drop the cached resolution — for tests that flip the environment. */
export function resetNativeAddonCache(): void {
    cached = undefined;
    cachedSdks = undefined;
}
