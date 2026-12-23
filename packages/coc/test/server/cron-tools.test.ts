/**
 * Tests for Cron & Wakeup LLM Tools
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NativeDatabase as Database } from '@plusplusoneplusplus/coc-native';
import {
    createCronTool,
    createScheduleWakeupTool,
} from '../../src/server/llm-tools/cron-tools';
import type { CronToolDeps, WakeupToolDeps } from '../../src/server/llm-tools/cron-tools';
import { NativeCronStore as CronStore } from '@plusplusoneplusplus/coc-native';
import type { CronExecutor } from '../../src/server/cron/cron-executor';

// ============================================================================
// Helpers
// ============================================================================

function makeCronToolDeps(overrides: Partial<CronToolDeps> = {}): CronToolDeps {
    const db = new Database(':memory:');
    const store = new CronStore(db);
    const executor: Partial<CronExecutor> = {
        armTimer: vi.fn(),
        disarmTimer: vi.fn(),
    };

    return {
        store,
        executor: executor as CronExecutor,
        processId: 'proc-123',
        resolveWorkspaceId: vi.fn().mockResolvedValue('ws-test'),
        ...overrides,
    };
}

function makeCronHandler(deps: CronToolDeps): (args: any) => Promise<any> {
    const { tool } = createCronTool(deps);
    return tool.handler as any;
}

function makeWakeupToolDeps(overrides: Partial<WakeupToolDeps> = {}): WakeupToolDeps {
    return {
        executor: { armTimer: vi.fn(), disarmTimer: vi.fn() } as any,
        processId: 'proc-123',
        resolveWorkspaceId: vi.fn().mockResolvedValue('ws-abc'),
        enqueueWakeup: vi.fn(),
        ...overrides,
    };
}

// ============================================================================
// cron tool — create
// ============================================================================

describe('cron tool create action', () => {
    let deps: CronToolDeps;
    let handler: (args: any) => Promise<any>;

    beforeEach(() => {
        deps = makeCronToolDeps();
        handler = makeCronHandler(deps);
    });

    it('creates a cron with valid interval string', async () => {
        const result = await handler({
            action: 'create',
            description: 'Monitor build',
            interval: '30s',
            prompt: 'Check build status',
        });

        expect(result.created).toBe(true);
        expect(result.cronId).toMatch(/^cron_/);
        expect(result.intervalMs).toBe(30000);
        expect(result.nextTickAt).toBeDefined();
        expect(result.expiresAt).toBeDefined();
        expect(deps.executor.armTimer).toHaveBeenCalledOnce();
    });

    it('persists the cron in the store', async () => {
        await handler({
            action: 'create',
            description: 'Persist test',
            interval: '1m',
            prompt: 'Check',
        });

        const crons = deps.store.getByProcess('proc-123');
        expect(crons).toHaveLength(1);
        expect(crons[0].description).toBe('Persist test');
        expect(crons[0].status).toBe('active');
    });

    it('resolves and persists workspaceId at creation', async () => {
        const result = await handler({
            action: 'create',
            description: 'Workspace test',
            interval: '1m',
            prompt: 'Check workspace',
        });

        expect(result.created).toBe(true);
        const cron = deps.store.getByProcess('proc-123')[0];
        expect(cron.workspaceId).toBe('ws-test');
        expect(deps.resolveWorkspaceId).toHaveBeenCalledWith('proc-123');
    });
});

// ============================================================================
// cron tool — cancel
// ============================================================================

describe('cron tool cancel action', () => {
    let deps: CronToolDeps;
    let handler: (args: any) => Promise<any>;

    beforeEach(() => {
        deps = makeCronToolDeps();
        handler = makeCronHandler(deps);
    });

    it('cancels an active cron', async () => {
        const createResult = await handler({
            action: 'create',
            description: 'To cancel',
            interval: '1m',
            prompt: 'Check',
        });

        const result = await handler({ action: 'cancel', cronId: createResult.cronId });
        expect(result.cancelled).toBe(true);

        const cron = deps.store.getById(createResult.cronId);
        expect(cron!.status).toBe('cancelled');
        expect(cron!.nextTickAt).toBeNull();
    });

    it('returns error for cron belonging to different process', async () => {
        // Create a cron with different processId
        const otherDeps = makeCronToolDeps({ processId: 'other-proc' });
        const otherHandler = makeCronHandler(otherDeps);
        const createResult = await otherHandler({
            action: 'create',
            description: 'Other proc',
            interval: '1m',
            prompt: 'Check',
        });

        // Now try to cancel from our process — but we need to share the store
        const sharedDeps = makeCronToolDeps({ store: otherDeps.store });
        const sharedHandler = makeCronHandler(sharedDeps);
        const result = await sharedHandler({ action: 'cancel', cronId: createResult.cronId });
        expect(result.error).toContain('different conversation');
    });
});

// ============================================================================
// cron tool — list
// ============================================================================

describe('cron tool list action', () => {
    let deps: CronToolDeps;
    let handler: (args: any) => Promise<any>;

    beforeEach(() => {
        deps = makeCronToolDeps();
        handler = makeCronHandler(deps);
    });

    it('lists all crons for the process', async () => {
        await handler({ action: 'create', description: 'Cron 1', interval: '1m', prompt: 'P1' });
        await handler({ action: 'create', description: 'Cron 2', interval: '5m', prompt: 'P2' });

        const result = await handler({ action: 'list' });
        expect(result.total).toBe(2);
        expect(result.crons).toHaveLength(2);
        expect(result.crons[0]).toHaveProperty('id');
        expect(result.crons[0]).toHaveProperty('description');
        expect(result.crons[0]).toHaveProperty('status');
    });

    it('does not list crons from other processes', async () => {
        // Create a cron on a different process
        const otherDeps = makeCronToolDeps({ processId: 'other-proc' });
        const otherHandler = makeCronHandler(otherDeps);
        await otherHandler({ action: 'create', description: 'Other', interval: '1m', prompt: 'P' });

        // Share the store but query from our process
        const sharedDeps: CronToolDeps = { ...deps, store: otherDeps.store };
        const sharedHandler = makeCronHandler(sharedDeps);
        const result = await sharedHandler({ action: 'list' });
        expect(result.total).toBe(0);
    });
});

// ============================================================================
// scheduleWakeup tool
// ============================================================================

describe('createScheduleWakeupTool', () => {
    let deps: WakeupToolDeps;
    let handler: (args: any) => Promise<any>;

    beforeEach(() => {
        deps = makeWakeupToolDeps();
        const { tool } = createScheduleWakeupTool(deps);
        handler = tool.handler as any;
    });

    it('schedules a wakeup with valid delay string', async () => {
        const result = await handler({
            prompt: 'Check back on this',
            delay: '30s',
        });

        expect(result.scheduled).toBe(true);
        expect(result.wakeupId).toMatch(/^wakeup_/);
        expect(result.delayMs).toBe(30000);
        expect(result.firesAt).toBeDefined();
        expect(deps.enqueueWakeup).toHaveBeenCalledOnce();
        expect(deps.enqueueWakeup).toHaveBeenCalledWith(expect.objectContaining({
            processId: 'proc-123',
            prompt: 'Check back on this',
            delayMs: 30000,
            workspaceId: 'ws-abc',
        }));
    });

    it('passes model override to enqueue', async () => {
        await handler({
            prompt: 'Check',
            delay: '5s',
            model: 'gpt-4',
        });

        expect(deps.enqueueWakeup).toHaveBeenCalledWith(expect.objectContaining({
            model: 'gpt-4',
        }));
    });

    it('resolves workspace ID before enqueueing', async () => {
        await handler({ prompt: 'Check', delay: '5s' });
        expect(deps.resolveWorkspaceId).toHaveBeenCalledWith('proc-123');
    });
});

// ============================================================================
// Tool metadata
// ============================================================================

describe('cron tool event emission', () => {
    it('create emits cron-created with the new cron', async () => {
        const emit = vi.fn();
        const deps = makeCronToolDeps({ emit });
        const handler = makeCronHandler(deps);
        const result: any = await handler({ action: 'create', description: 'd', interval: '30s', prompt: 'p' });
        expect(result.created).toBe(true);
        expect(emit).toHaveBeenCalledTimes(1);
        const evt = emit.mock.calls[0][0];
        expect(evt.type).toBe('cron-created');
        expect(evt.cron.id).toBe(result.cronId);
        expect(evt.cron.processId).toBe('proc-123');
    });

    it('cancel emits cron-cancelled', async () => {
        const emit = vi.fn();
        const deps = makeCronToolDeps({ emit });
        const handler = makeCronHandler(deps);
        const createRes: any = await handler({ action: 'create', description: 'd', interval: '30s', prompt: 'p' });
        emit.mockClear();
        const cancelRes: any = await handler({ action: 'cancel', cronId: createRes.cronId });
        expect(cancelRes.cancelled).toBe(true);
        expect(emit).toHaveBeenCalledTimes(1);
        expect(emit.mock.calls[0][0].type).toBe('cron-cancelled');
        expect(emit.mock.calls[0][0].cron.status).toBe('cancelled');
    });
});
