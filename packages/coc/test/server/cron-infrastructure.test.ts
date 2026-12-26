import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NativeDatabase as Database } from '@plusplusoneplusplus/coc-native';
import { initializeDatabase, type ProcessStore, type TaskQueueManager } from '@plusplusoneplusplus/forge';
import { NativeCronStore as CronStore } from '@plusplusoneplusplus/coc-native';
import { createCronInfrastructure } from '../../src/server/infrastructure/cron-infrastructure';

// ============================================================================
// Helpers
// ============================================================================

function createTestDb(): Database {
    const db = new Database(':memory:');
    initializeDatabase(db);
    return db;
}

function createTestCronStore(db: Database): CronStore {
    return new CronStore(db);
}

function makeCron(overrides: Partial<Record<string, unknown>> = {}) {
    const { workspaceId, ...rest } = overrides;
    return {
        id: `cron_${Math.random().toString(36).slice(2, 8)}`,
        processId: 'proc_test1',
        description: 'Test cron',
        intervalMs: 60000,
        status: 'active' as const,
        createdAt: new Date().toISOString(),
        lastTickAt: null,
        nextTickAt: new Date(Date.now() + 60000).toISOString(),
        tickCount: 0,
        consecutiveFailures: 0,
        expiresAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
        pausedReason: null,
        prompt: 'Check status',
        model: null,
        ...rest,
        ...(workspaceId !== undefined ? { workspaceId } : {}),
    };
}

// ============================================================================
// Tests
// ============================================================================

describe('Cron Infrastructure', () => {
    let db: Database;
    let cronStore: CronStore;

    beforeEach(() => {
        db = createTestDb();
        cronStore = createTestCronStore(db);
    });

    afterEach(() => {
        try { db.close(); } catch { /* ok */ }
    });

    describe('workspaceId backfill', () => {
        it('backfills workspaceId for legacy rows on startup', async () => {
            // Insert legacy rows without workspaceId
            cronStore.insert(makeCron({ id: 'cron_legacy1', processId: 'proc_resolvable' }));
            cronStore.insert(makeCron({ id: 'cron_legacy2', processId: 'proc_unresolvable' }));
            cronStore.insert(makeCron({ id: 'cron_existing', processId: 'proc_already', workspaceId: 'ws-existing' }));

            await createCronInfrastructure({
                dataDir: '',
                queueFacade: {} as TaskQueueManager,
                store: { getDatabase: () => db } as unknown as ProcessStore,
                emit: vi.fn(),
                resolveWorkspaceId: async processId => (processId === 'proc_resolvable' ? 'ws-resolved' : undefined),
                executeFollowUp: vi.fn(),
            });

            // Resolvable cron should be backfilled
            const legacy1 = cronStore.getById('cron_legacy1')!;
            expect(legacy1.workspaceId).toBe('ws-resolved');

            // Unresolvable cron stays without workspaceId
            const legacy2 = cronStore.getById('cron_legacy2')!;
            expect(legacy2.workspaceId).toBeUndefined();

            // Already-set workspaceId remains unchanged
            const existing = cronStore.getById('cron_existing')!;
            expect(existing.workspaceId).toBe('ws-existing');
        });
    });
});
