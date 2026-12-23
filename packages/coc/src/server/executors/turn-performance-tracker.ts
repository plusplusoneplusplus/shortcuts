/**
 * Turn Performance Tracker
 *
 * Holds the per-turn in-flight timing state (enqueued/started/first-output
 * timestamps) and the pure derivation that turns it into a
 * {@link TurnPerformanceEvent} at settlement.
 *
 * Hot-path contract: {@link TurnPerformanceTracker.markFirstOutput} is called
 * on every output chunk and must stay O(1) with no I/O — it is a map lookup
 * plus one guarded timestamp assignment that fires at most once per turn.
 * The single event emission happens at turn settlement via
 * {@link TurnPerformanceTracker.settle}.
 *
 * State is keyed by processId (one in-flight turn per process at a time),
 * and every derived event carries its own processId + turnIndex — never
 * global.
 */

import type { TurnPerformanceEvent, TurnPerformanceStatus } from '@plusplusoneplusplus/coc-native';
import type { TokenUsage } from '../../agents';

// ============================================================================
// Types
// ============================================================================

/** In-flight timing state for one running turn. Epoch-ms numbers. */
export interface InFlightTurnTiming {
    /** When the turn was enqueued, if known. */
    enqueuedAt?: number;
    /** When the executor started running the turn. */
    startedAt: number;
    /** Stamped once on the first output chunk; undefined until then. */
    firstOutputAt?: number;
}

/**
 * Sink for settled turn events. Implemented by `TurnPerformanceStore`;
 * kept as a minimal interface so executors stay decoupled from the storage
 * layer and tests can inject a spy.
 */
export interface TurnPerformanceRecorder {
    record(event: TurnPerformanceEvent): boolean;
}

/** Descriptive context handed in at settlement to complete the event. */
export interface TurnSettlementContext {
    turnIndex: number;
    workspaceId?: string;
    provider?: string;
    model?: string;
    effortTier?: string;
    mode?: string;
    kind?: string;
    tokenUsage?: TokenUsage;
    status: TurnPerformanceStatus;
}

// ============================================================================
// Pure derivation
// ============================================================================

// `computeAssistantResponseOrdinal` and `deriveTurnPerformanceEvent` (the
// metric turn index and the event a finished turn records) run in
// `@plusplusoneplusplus/coc-native` (`executor-prompts.ts`).
import { deriveTurnPerformanceEvent } from '@plusplusoneplusplus/coc-native';
export { computeAssistantResponseOrdinal, deriveTurnPerformanceEvent } from '@plusplusoneplusplus/coc-native';

// ============================================================================
// Tracker
// ============================================================================

/**
 * Per-process registry of in-flight turn timing.
 *
 * Lifecycle: `begin()` when the executor starts a turn, `markFirstOutput()`
 * on every output chunk (idempotent, O(1)), then exactly one of `settle()`
 * (returns the derived event and clears state) or `abandon()` (clears state
 * without an event, e.g. when a retry resets the turn).
 *
 * If `begin()` was never called (e.g. a process resumed mid-turn so
 * `startedAt` is unknown), `markFirstOutput` is a no-op and `settle` returns
 * `undefined` — a bogus TTFT is never recorded.
 */
export class TurnPerformanceTracker {
    private readonly inflight = new Map<string, InFlightTurnTiming>();

    /** Stamp the start of a turn. Overwrites any stale entry for the process. */
    begin(processId: string, options?: { enqueuedAt?: number }): void {
        this.inflight.set(processId, {
            startedAt: Date.now(),
            ...(options?.enqueuedAt !== undefined ? { enqueuedAt: options.enqueuedAt } : {}),
        });
    }

    /**
     * Stamp the first output chunk for the process's in-flight turn.
     * O(1); assigns a timestamp at most once per turn; no-op when no turn
     * is in flight.
     */
    markFirstOutput(processId: string): void {
        const timing = this.inflight.get(processId);
        if (timing && timing.firstOutputAt === undefined) {
            timing.firstOutputAt = Date.now();
        }
    }

    /** Whether a turn is currently being timed for the process. */
    hasInFlight(processId: string): boolean {
        return this.inflight.has(processId);
    }

    /** Read-only view of the in-flight timing (for tests/diagnostics). */
    getInFlight(processId: string): Readonly<InFlightTurnTiming> | undefined {
        return this.inflight.get(processId);
    }

    /**
     * Settle the in-flight turn: derive the event, clear the state.
     * Returns `undefined` when no turn was being timed (never fabricates
     * a row with an unknown `startedAt`).
     */
    settle(processId: string, context: TurnSettlementContext): TurnPerformanceEvent | undefined {
        const timing = this.inflight.get(processId);
        if (!timing) return undefined;
        this.inflight.delete(processId);
        return deriveTurnPerformanceEvent(processId, timing, context, Date.now());
    }

    /** Drop the in-flight timing without producing an event. */
    abandon(processId: string): void {
        this.inflight.delete(processId);
    }
}
