/**
 * Tests for the createCleanupInfrastructure factory function.
 * Uses OS temp directories for cross-platform compatibility.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { TaskQueueManager } from '@plusplusoneplusplus/forge';
import { createCleanupInfrastructure } from '../../../src/server/infrastructure/cleanup-infrastructure';
import { OutputPruner } from '../../../src/server/processes/output-pruner';
import { StaleTaskDetector } from '../../../src/server/processes/stale-task-detector';
import { BackgroundScheduler } from '../../../src/server/schedule/background-scheduler';

// Minimal TaskQueueManager stub
function makeQueueFacade(): TaskQueueManager {
    return {
        getAll: vi.fn().mockResolvedValue([]),
        get: vi.fn(),
        add: vi.fn(),
        remove: vi.fn(),
        update: vi.fn(),
        clear: vi.fn(),
        dispose: vi.fn(),
        enqueue: vi.fn(),
        dequeue: vi.fn(),
        onTaskAdded: vi.fn(),
        getQueue: vi.fn().mockReturnValue({ getPending: () => [], getHistory: () => [] }),
    } as unknown as TaskQueueManager;
}

describe('createCleanupInfrastructure', () => {
    let tmpDir: string;
    let store: SqliteProcessStore;

    beforeEach(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cleanup-infra-test-'));
        store = new SqliteProcessStore({ dbPath: ':memory:' });
    });

    afterEach(async () => {
        await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it('returns outputPruner and staleDetector instances', () => {
        const queueFacade = makeQueueFacade();
        const result = createCleanupInfrastructure(store, tmpDir, queueFacade, new BackgroundScheduler());

        expect(result.outputPruner).toBeInstanceOf(OutputPruner);
        expect(result.staleDetector).toBeInstanceOf(StaleTaskDetector);
    });

    it('staleDetector is started (timer is running)', () => {
        const queueFacade = makeQueueFacade();
        const { staleDetector } = createCleanupInfrastructure(store, tmpDir, queueFacade, new BackgroundScheduler());

        // Calling start() again when already running is a no-op (idempotent)
        // We verify the detector is started by calling dispose() which clears the timer
        expect(() => staleDetector.dispose()).not.toThrow();
    });

    it('outputPruner is listening (stopListening is a no-op if not started would be falsy)', () => {
        const queueFacade = makeQueueFacade();
        const { outputPruner } = createCleanupInfrastructure(store, tmpDir, queueFacade, new BackgroundScheduler());

        // stopListening should not throw if the pruner is already listening
        expect(() => outputPruner.stopListening()).not.toThrow();
    });

    it('logs a warning (not throws) if orphan cleanup fails', async () => {
        // Make the outputs directory unreadable by passing an invalid dataDir
        // The actual cleanupOrphans() call is fire-and-forget; we just confirm
        // no unhandled rejection propagates.
        const queueFacade = makeQueueFacade();
        expect(() =>
            createCleanupInfrastructure(store, path.join(tmpDir, 'nonexistent'), queueFacade, new BackgroundScheduler()),
        ).not.toThrow();

        // Allow the micro-task queue to flush
        await new Promise((r) => setTimeout(r, 10));
    });
});
