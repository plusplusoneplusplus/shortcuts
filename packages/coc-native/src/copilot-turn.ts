/**
 * One Copilot run's session events as CoC actions, decided natively
 * (`rust/core/src/copilot/turn.rs`). coc-agent-sdk's `StreamingSession`
 * feeds each `session.event` in and runs the actions that come back.
 *
 * Rust owns the run's decisions: reply text and its paragraph breaks, the
 * rewind anchor, usage sums and context snapshots, when the run settles or
 * fails (idle, grace timer, steers in flight, background tasks, compaction
 * draining, empty answers, abort) and the compaction events. The caller keeps
 * the timers, the session calls, tool-call records and todo reads.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type NativeCopilotTurn = Bindings.NativeCopilotTurn;
export type CopilotTurnOutput = Bindings.CopilotTurnOutput;

/** The slice of the addon this capability needs. */
export interface NativeCopilotTurnAddon {
    NativeCopilotTurn: typeof Bindings.NativeCopilotTurn;
}

function isCopilotTurnAddon(addon: unknown): addon is NativeCopilotTurnAddon {
    const candidate = addon as Partial<NativeCopilotTurnAddon> | null;
    return typeof candidate?.NativeCopilotTurn === 'function'
        && typeof candidate.NativeCopilotTurn.prototype?.graceFired === 'function';
}

let cached: NativeCopilotTurnAddon | undefined;

/** Required Copilot turn capability; a missing or stale addon is a hard error. */
export function loadNativeCopilotTurn(): NativeCopilotTurnAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isCopilotTurnAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Copilot turn capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** A new run. `streams`: the caller streams reply text. */
export function createCopilotTurn(streams: boolean): NativeCopilotTurn {
    return new (loadNativeCopilotTurn().NativeCopilotTurn)(streams);
}
