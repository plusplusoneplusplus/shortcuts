/**
 * The shared agent turn engine, run natively (`rust/core/src/agent_turn`).
 * coc-agent-sdk's `IdleWatchdog`, `TurnEngine`, Autopilot guard and stream
 * error checks drive it.
 *
 * Rust owns the decisions: which timer is due and when, whether an idle fire
 * was suppressed, when a nudged Autopilot turn made no progress, and which
 * errors mean the agent's stdio is gone. The caller keeps the clock (one
 * `setTimeout` to the next deadline, `Date.now()`), the callbacks and the SDK
 * calls.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

export type NativeTurnTimers = Bindings.NativeTurnTimers;
export type NativeAutopilotProgress = Bindings.NativeAutopilotProgress;
export type TurnTimerKind = 'timeout' | 'idle' | 'grace';

/** The slice of the addon this capability needs. */
export interface NativeAgentTurnAddon {
    NativeTurnTimers: typeof Bindings.NativeTurnTimers;
    NativeAutopilotProgress: typeof Bindings.NativeAutopilotProgress;
    isAgentStreamDestroyed: typeof Bindings.isAgentStreamDestroyed;
    isAgentConnectionDisposed: typeof Bindings.isAgentConnectionDisposed;
}

function isAgentTurnAddon(addon: unknown): addon is NativeAgentTurnAddon {
    const candidate = addon as Partial<NativeAgentTurnAddon> | null;
    return typeof candidate?.NativeTurnTimers === 'function'
        && typeof candidate.NativeTurnTimers.prototype?.takeDue === 'function'
        && typeof candidate.NativeAutopilotProgress === 'function'
        && typeof candidate.isAgentStreamDestroyed === 'function'
        && typeof candidate.isAgentConnectionDisposed === 'function';
}

let cached: NativeAgentTurnAddon | undefined;

/** Required agent turn capability; a missing or stale addon is a hard error. */
export function loadNativeAgentTurn(): NativeAgentTurnAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isAgentTurnAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the agent turn capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** New turn timers. Zero, negative or non-finite lengths turn a timer off. */
export function createTurnTimers(timeoutMs: number, idleMs: number, graceMs: number): NativeTurnTimers {
    return new (loadNativeAgentTurn().NativeTurnTimers)(timeoutMs, idleMs, graceMs);
}

/** New Autopilot progress tracking for one request. */
export function createAutopilotProgress(): NativeAutopilotProgress {
    return new (loadNativeAgentTurn().NativeAutopilotProgress)();
}

/** Whether an error message says the agent's JSON-RPC stream is gone. */
export function isAgentStreamDestroyed(message: string): boolean {
    return loadNativeAgentTurn().isAgentStreamDestroyed(message);
}

/** Whether an error message says the agent's JSON-RPC connection was disposed. */
export function isAgentConnectionDisposed(message: string): boolean {
    return loadNativeAgentTurn().isAgentConnectionDisposed(message);
}
