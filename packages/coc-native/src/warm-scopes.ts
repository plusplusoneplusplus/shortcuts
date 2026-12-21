/**
 * Warm provider client bookkeeping, run natively (`rust/core/src/warm_scopes.rs`).
 * coc-agent-sdk's `WarmClientRegistry` drives it.
 *
 * Rust owns the decisions per `(provider, scope)` key: reuse the parked
 * client, attach to the start in flight or start one; refcounts; idle
 * deadlines; pins (least recently pinned unpinned past the cap); which status
 * changes observers see; and whether a start's result is stale because the
 * key was evicted meanwhile (generations). The caller keeps the clients, their
 * start promises, the clock (one `setTimeout` to `nextDeadline()`,
 * `Date.now()`) and the listener.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type NativeWarmScopes = Bindings.NativeWarmScopes;
export type WarmStatusChange = Bindings.WarmStatusChange;

/** The slice of the addon this capability needs. */
export interface NativeWarmScopesAddon {
    NativeWarmScopes: typeof Bindings.NativeWarmScopes;
}

function isWarmScopesAddon(addon: unknown): addon is NativeWarmScopesAddon {
    const candidate = addon as Partial<NativeWarmScopesAddon> | null;
    return typeof candidate?.NativeWarmScopes === 'function'
        && typeof candidate.NativeWarmScopes.prototype?.takeDue === 'function';
}

let cached: NativeWarmScopesAddon | undefined;

/** Required warm scopes capability; a missing or stale addon is a hard error. */
export function loadNativeWarmScopes(): NativeWarmScopesAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isWarmScopesAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the warm scopes capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/**
 * New warm scopes. `ttlMs` above zero turns warming on; `maxPinned` at or
 * below zero turns pinning off.
 */
export function createWarmScopes(ttlMs: number, maxPinned: number): NativeWarmScopes {
    return new (loadNativeWarmScopes().NativeWarmScopes)(ttlMs, maxPinned);
}
