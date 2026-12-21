/**
 * Verifies the builder reuses the process store's database handle (rows are
 * visible on the same DB) and that dispose leaves the borrowed handle open.
 */

import { describe, it, expect } from 'vitest';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { TurnPerformanceEvent } from '@plusplusoneplusplus/coc-native';
import { createTurnPerformanceInfrastructure } from '../../../src/server/infrastructure/turn-performance-infrastructure';

function makeEvent(): TurnPerformanceEvent {
    return {
        id: 'proc-1:0',
        processId: 'proc-1',
        turnIndex: 0,
        workspaceId: null,
        provider: 'claude',
        model: null,
        effortTier: null,
        mode: 'ask',
        kind: 'chat',
        enqueuedAt: null,
        startedAt: '2026-08-20T10:00:00.000Z',
        firstOutputAt: '2026-08-20T10:00:02.000Z',
        endedAt: '2026-08-20T10:00:10.000Z',
        ttftMs: 2000,
        queueWaitMs: null,
        generationMs: 8000,
        wallMs: 10000,
        inputTokens: null,
        outputTokens: 400,
        totalTokens: null,
        tpsGeneration: 50,
        tpsWall: 40,
        status: 'completed',
    };
}

describe('createTurnPerformanceInfrastructure', () => {
    it('reuses the SqliteProcessStore handle', () => {
        const store = new SqliteProcessStore({ dbPath: ':memory:' });
        const infra = createTurnPerformanceInfrastructure('/unused-data-dir', store);

        expect(infra.turnPerformanceStore.isEnabled()).toBe(true);
        expect(infra.turnPerformanceStore.record(makeEvent())).toBe(true);

        // The row landed on the store's own handle, not a separate database.
        const row = store.getDatabase()
            .prepare('SELECT process_id FROM turn_performance WHERE id = ?')
            .get('proc-1:0') as { process_id: string } | undefined;
        expect(row?.process_id).toBe('proc-1');

        // Dispose must not close the borrowed handle.
        infra.dispose();
        expect(() => store.getDatabase().prepare('SELECT 1').get()).not.toThrow();
    });
});
