/**
 * One Claude turn's stream-json frames as CoC actions, decided natively
 * (`rust/core/src/claude/turn.rs`). coc-agent-sdk's Claude service feeds
 * each frame in (`push`, then `process` unless the turn was aborted in
 * between) and runs the actions that come back, in order.
 *
 * Rust owns the turn's decisions: prompt delivery and the rewind anchor,
 * reply text (streamed deltas, finished messages, result text, the
 * thinking-only answer fallback), tool events, background tasks and when the
 * turn settles or fails, compaction events and usage. The caller keeps the
 * timers, the live session, the input gate, context-usage requests,
 * `ToolCall` records and logging.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type NativeClaudeTurn = Bindings.NativeClaudeTurn;
export type ClaudeTurnOutput = Bindings.ClaudeTurnOutput;

/** The slice of the addon this capability needs. */
export interface NativeClaudeTurnAddon {
    NativeClaudeTurn: typeof Bindings.NativeClaudeTurn;
}

function isClaudeTurnAddon(addon: unknown): addon is NativeClaudeTurnAddon {
    const candidate = addon as Partial<NativeClaudeTurnAddon> | null;
    return typeof candidate?.NativeClaudeTurn === 'function'
        && typeof candidate.NativeClaudeTurn.prototype?.postDrainFired === 'function';
}

let cached: NativeClaudeTurnAddon | undefined;

/** Required Claude turn capability; a missing or stale addon is a hard error. */
export function loadNativeClaudeTurn(): NativeClaudeTurnAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isClaudeTurnAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Claude turn capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/**
 * A new turn. `promptUuid`: the uuid sent with the prompt; `sessionId`: the
 * id the turn starts on; `live`: it runs on a live session kept open after it.
 */
export function createClaudeTurn(promptUuid: string, sessionId: string, live: boolean): NativeClaudeTurn {
    return new (loadNativeClaudeTurn().NativeClaudeTurn)(promptUuid, sessionId, live);
}
