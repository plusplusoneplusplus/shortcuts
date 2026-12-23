/**
 * Covers the tracker lifecycle, including the AC-01 contract that
 * `appendOutputChunk` stamps `firstOutputAt` exactly once across many chunks.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { TokenUsage } from '../../../src/agents';
import {
    TurnPerformanceTracker,
    type TurnSettlementContext,
} from '../../../src/server/executors/turn-performance-tracker';
import { BaseExecutor } from '../../../src/server/executors/base-executor';
import { createMockProcessStore } from '../helpers/mock-process-store';

// ============================================================================
// Fixtures
// ============================================================================

const T0 = Date.parse('2026-08-20T10:00:00.000Z');

function usage(overrides: Partial<TokenUsage> = {}): TokenUsage {
    return {
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 1500,
        turnCount: 1,
        ...overrides,
    };
}

function context(overrides: Partial<TurnSettlementContext> = {}): TurnSettlementContext {
    return { turnIndex: 0, status: 'completed', ...overrides };
}

// ============================================================================
// TurnPerformanceTracker — lifecycle
// ============================================================================

describe('TurnPerformanceTracker', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(T0);
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('begin → markFirstOutput → settle produces a complete event and clears state', () => {
        const tracker = new TurnPerformanceTracker();
        tracker.begin('proc-1', { enqueuedAt: T0 - 1_000 });

        vi.setSystemTime(T0 + 3_000);
        tracker.markFirstOutput('proc-1');

        vi.setSystemTime(T0 + 10_000);
        const event = tracker.settle('proc-1', context({ turnIndex: 2, tokenUsage: usage() }));

        expect(event).toBeDefined();
        expect(event!.id).toBe('proc-1:2');
        expect(event!.queueWaitMs).toBe(1_000);
        expect(event!.ttftMs).toBe(3_000);
        expect(event!.wallMs).toBe(10_000);
        expect(tracker.hasInFlight('proc-1')).toBe(false);
        // second settle for the same process yields nothing
        expect(tracker.settle('proc-1', context())).toBeUndefined();
    });

    it('markFirstOutput stamps exactly once across many chunks', () => {
        const tracker = new TurnPerformanceTracker();
        tracker.begin('proc-1');

        vi.setSystemTime(T0 + 1_000);
        tracker.markFirstOutput('proc-1');
        const first = tracker.getInFlight('proc-1')!.firstOutputAt;

        for (let i = 0; i < 100; i++) {
            vi.setSystemTime(T0 + 2_000 + i);
            tracker.markFirstOutput('proc-1');
        }
        expect(tracker.getInFlight('proc-1')!.firstOutputAt).toBe(first);
        expect(first).toBe(T0 + 1_000);
    });

    it('markFirstOutput/settle without begin are safe no-ops (resumed mid-turn: no bogus row)', () => {
        const tracker = new TurnPerformanceTracker();
        tracker.markFirstOutput('unknown-proc');
        expect(tracker.hasInFlight('unknown-proc')).toBe(false);
        expect(tracker.settle('unknown-proc', context())).toBeUndefined();
    });

    it('abandon drops state without producing an event', () => {
        const tracker = new TurnPerformanceTracker();
        tracker.begin('proc-1');
        tracker.abandon('proc-1');
        expect(tracker.settle('proc-1', context())).toBeUndefined();
    });

    it('timing state is per-process: concurrent turns do not bleed into each other', () => {
        const tracker = new TurnPerformanceTracker();
        tracker.begin('proc-a');
        vi.setSystemTime(T0 + 1_000);
        tracker.begin('proc-b');

        vi.setSystemTime(T0 + 2_000);
        tracker.markFirstOutput('proc-a');
        vi.setSystemTime(T0 + 5_000);
        tracker.markFirstOutput('proc-b');

        vi.setSystemTime(T0 + 6_000);
        const a = tracker.settle('proc-a', context({ turnIndex: 0 }));
        const b = tracker.settle('proc-b', context({ turnIndex: 0 }));

        expect(a!.ttftMs).toBe(2_000);
        expect(b!.ttftMs).toBe(4_000);
        expect(a!.processId).toBe('proc-a');
        expect(b!.processId).toBe('proc-b');
    });

    it('begin overwrites a stale entry so a retried turn restarts timing cleanly', () => {
        const tracker = new TurnPerformanceTracker();
        tracker.begin('proc-1');
        vi.setSystemTime(T0 + 1_000);
        tracker.markFirstOutput('proc-1');

        vi.setSystemTime(T0 + 2_000);
        tracker.begin('proc-1'); // retry
        expect(tracker.getInFlight('proc-1')!.firstOutputAt).toBeUndefined();
        expect(tracker.getInFlight('proc-1')!.startedAt).toBe(T0 + 2_000);
    });
});

// ============================================================================
// BaseExecutor.appendOutputChunk integration
// ============================================================================

/** Minimal concrete executor exposing the protected members under test. */
class TimingTestExecutor extends BaseExecutor {
    public appendOutputChunkPublic(processId: string, chunk: string): void {
        this.appendOutputChunk(processId, chunk);
    }
    public get turnPerformancePublic(): TurnPerformanceTracker {
        return this.turnPerformance;
    }
    public getOutputBufferPublic(processId: string): string {
        return this.getOutputBuffer(processId);
    }
}

describe('BaseExecutor.appendOutputChunk first-output stamp', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(T0);
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('stamps firstOutputAt exactly once across many chunks and still buffers output', () => {
        const executor = new TimingTestExecutor(createMockProcessStore());
        executor.turnPerformancePublic.begin('proc-1');

        vi.setSystemTime(T0 + 750);
        executor.appendOutputChunkPublic('proc-1', 'first ');
        for (let i = 0; i < 200; i++) {
            vi.setSystemTime(T0 + 1_000 + i * 10);
            executor.appendOutputChunkPublic('proc-1', 'x');
        }

        const timing = executor.turnPerformancePublic.getInFlight('proc-1');
        expect(timing!.firstOutputAt).toBe(T0 + 750);
        expect(executor.getOutputBufferPublic('proc-1')).toBe('first ' + 'x'.repeat(200));
    });

    it('chunks arriving with no turn in flight do not fabricate timing state', () => {
        const executor = new TimingTestExecutor(createMockProcessStore());
        executor.appendOutputChunkPublic('proc-1', 'chunk');
        expect(executor.turnPerformancePublic.hasInFlight('proc-1')).toBe(false);
        expect(executor.getOutputBufferPublic('proc-1')).toBe('chunk');
    });
});

// ============================================================================
// computeAssistantResponseOrdinal
// ============================================================================
