/**
 * The Connect API's decision logic from `rust/api-core` (`coc-api-core`),
 * which Verus proves correct for every input (CI: `.github/workflows/verus.yml`).
 * The server calls these instead of deciding in TypeScript.
 *
 * Chat delivery: where a follow-up goes (steer, buffer, or a new turn) and
 * which buffered message a finished turn starts.
 *
 * Project order: the same rules as `coc-api`'s `moveProjectToPlace` and
 * `moveProjectToFront`, which the browser and the mock server still use.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import type { NativeAddonStatus } from './types';

/** The exact addon slice the API core capability requires. */
export interface NativeApiCoreAddon {
    moveProjectToPlace: typeof Bindings.moveProjectToPlace;
    moveProjectToFront: typeof Bindings.moveProjectToFront;
    routeFollowUp: typeof Bindings.routeFollowUp;
    nextPendingToDrain: typeof Bindings.nextPendingToDrain;
}

const FUNCTIONS = ['moveProjectToPlace', 'moveProjectToFront', 'routeFollowUp', 'nextPendingToDrain'] as const;

function isApiCoreAddon(addon: unknown): addon is NativeApiCoreAddon {
    const candidate = addon as NativeApiCoreAddon | null;
    return !!candidate && FUNCTIONS.every(name => typeof candidate[name] === 'function');
}

/**
 * Load the API core capability.
 *
 * Throws {@link NativeAddonLoadError} for a missing, unloadable, or
 * capability-stale binary.
 */
export function loadNativeApiCore(): NativeApiCoreAddon {
    const addon = loadNativeAddon();
    if (isApiCoreAddon(addon)) return addon;
    const { binaryPath } = nativeAddonStatus();
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${binaryPath} loaded but does not export the API core capability.\n` +
            'The binary predates it — rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Whether the capability is usable, and why not. Never throws. */
export function nativeApiCoreStatus(): NativeAddonStatus {
    const status = nativeAddonStatus();
    if (!status.loaded) return status;
    if (isApiCoreAddon(loadNativeAddon())) return status;
    return {
        loaded: false,
        binaryPath: status.binaryPath,
        reason: `${status.binaryPath} does not export the API core capability`,
    };
}

/**
 * Move one id to `place` (from 0) in the full project order; the ids between
 * shift by one. A place past the end moves it last; an unknown id leaves the
 * order as is.
 */
export function moveProjectToPlace(current: readonly string[], id: string, place: number): string[] {
    return loadNativeApiCore().moveProjectToPlace([...current], id, Math.trunc(place));
}

/** Move one id to the front of the full project order (added when absent). */
export function moveProjectToFront(current: readonly string[], id: string): string[] {
    return loadNativeApiCore().moveProjectToFront([...current], id);
}

export type FollowUpFacts = Bindings.NativeFollowUpFacts;
export type FollowUpRoute = 'direct' | 'buffer' | 'steer' | 'enqueue';

/**
 * Where a follow-up message to a chat goes. Proved: a new turn never starts
 * while one is live for the chat or a compaction is pending, a steer only
 * joins a running turn in the same mode, and a review never jumps ahead of an
 * open question or buffered messages.
 */
export function routeFollowUp(facts: FollowUpFacts): FollowUpRoute {
    return loadNativeApiCore().routeFollowUp(facts) as FollowUpRoute;
}

/**
 * Which buffered message a finished turn starts: the index of the first that
 * is not obsolete (drop the obsolete ones before it), or undefined when none
 * remains or the chat was cancelled.
 */
export function nextPendingToDrain(obsolete: readonly boolean[], cancelled: boolean): number | undefined {
    return loadNativeApiCore().nextPendingToDrain([...obsolete], cancelled) ?? undefined;
}
