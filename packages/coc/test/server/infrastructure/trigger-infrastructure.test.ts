/**
 * The trigger infrastructure over an in-memory `SqliteProcessStore` whose
 * database it shares: watches that coc-server keeps are created, reconciled at
 * the start here, and a server without coc-server
 * says so instead of keeping a watch that never looks.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getLogger } from '@plusplusoneplusplus/coc-core';
import { SqliteProcessStore, TaskQueueManager } from '@plusplusoneplusplus/forge';
import { createTriggerInfrastructure } from '../../../src/server/infrastructure/trigger-infrastructure';
import { PullRequestChatBindingStore } from '@plusplusoneplusplus/coc-native';
import type { Trigger } from '../../../src/server/triggers/trigger-types';

// Owners are read once per process.
let owner: 'node' | 'server' = 'server';
const channel = vi.hoisted(() => ({ call: vi.fn(async (): Promise<unknown> => null) }));
vi.mock('@plusplusoneplusplus/coc-native', async original => ({
    ...await original<typeof import('@plusplusoneplusplus/coc-native')>(), internalChannel: () => channel, storeOwner: () => owner,
}));

const BASE = Date.parse('2026-01-01T00:00:00.000Z');

function makeTrigger(overrides: Partial<Trigger> = {}): Trigger {
    return {
        id: overrides.id ?? 'trigger_1',
        workspaceId: overrides.workspaceId ?? 'ws_a',
        processId: overrides.processId ?? 'proc_a',
        status: overrides.status ?? 'active',
        event: overrides.event ?? {
            type: 'condition-monitor',
            monitor: 'ci-failure',
            originId: 'origin_1',
            prId: '42',
            pollIntervalMs: 60_000,
            lastSeenChecks: {},
        },
        action: overrides.action ?? {
            type: 'send-message',
            processId: 'proc_a',
            prompt: 'fix the CI',
            mode: 'autopilot',
        },
        inFlight: overrides.inFlight ?? false,
        createdAt: overrides.createdAt ?? '2026-01-01T00:00:00.000Z',
        expiresAt: overrides.expiresAt ?? '2099-01-01T00:00:00.000Z',
        lastTickAt: 'lastTickAt' in overrides ? overrides.lastTickAt! : null,
        nextTickAt: 'nextTickAt' in overrides ? overrides.nextTickAt! : null,
    };
}

function makeQueueFacade() {
    const queue = new TaskQueueManager();
    return Object.assign(queue, { enqueue: vi.fn(queue.enqueue.bind(queue)) });
}

const CREATE = { processId: 'proc_a', event: {
    type: 'condition-monitor', monitor: 'ci-failure', originId: 'origin_1', prId: '42',
} };

describe('createTriggerInfrastructure', () => {
    let store: SqliteProcessStore;

    beforeEach(async () => {
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        await store.addProcess({ id: 'proc_a', type: 'chat', status: 'completed',
            promptPreview: 'PR owner', startTime: new Date(BASE), metadata: { workspaceId: 'ws_a', mode: 'autopilot' } });
        new PullRequestChatBindingStore(store.getDatabase()).bind('origin_1', '42', 'proc_a');
        owner = 'server';
        channel.call.mockClear();
    });

    afterEach(() => {
        try { store.close(); } catch { /* ignore */ }
    });

    async function build() {
        const queueFacade = makeQueueFacade();
        const infra = await createTriggerInfrastructure({
            dataDir: '/tmp/coc-trigger-infra-test',
            queueFacade,
            deliveryBridge: { executeFollowUp: vi.fn(), isSessionAlive: vi.fn(),
                enqueue: async input => queueFacade.enqueue(input), getTask: id => queueFacade.getTask(id) },
            store,
            emit: vi.fn(),
            ciChecksFetcher: vi.fn(async () => ({ prStatus: 'open' as const, prNumber: 42, checks: [] })),
        });
        return Object.assign(infra, { queueFacade });
    }

    it('creates monitors through the tool capability with workspace validation, and names them to coc-server', async () => {
        const infra = await build();
        const trigger = await infra.createTrigger('ws_a', CREATE, true);
        expect(channel.call).toHaveBeenCalledWith('pr_watches', 'changed', { id: trigger.id });
        expect(infra.triggerStore.getById(trigger.id)).toEqual(trigger);
        expect((await infra.createTrigger('ws_a', CREATE, true)).id).toBe(trigger.id);
        await expect(infra.createTrigger('ws_b', CREATE, true)).rejects.toThrow('different workspace');
        expect(infra.triggerStore.getAll()).toHaveLength(1);
        infra.dispose();
        expect(channel.call).toHaveBeenLastCalledWith('pr_watches', 'stop', {});
    });

    it('reports a completed durable PR repair after a restart without repeating delivery', async () => {
        const first = await build();
        const event = { ...makeTrigger().event, repairDelivery: {
            id: 'repair-1', prompt: 'Resolve conflict', state: 'admitted' as const, attempts: 1,
        } };
        first.triggerStore.insert(makeTrigger({ id: 'repair-monitor', inFlight: true, event }));
        await store.appendConversationTurn('proc_a', turnIndex => ({
            role: 'user', turnIndex, content: 'Resolve conflict', timestamp: new Date(BASE), timeline: [],
            turnSource: { source: 'trigger', triggerId: 'repair-monitor', deliveryId: 'repair-1' },
        }));
        await store.updateProcess('proc_a', { status: 'completed' });
        const restored = await build();
        expect(channel.call).toHaveBeenCalledWith('pr_watches', 'done', { id: 'repair-monitor', success: true, deliveryId: 'repair-1' });
        expect(restored.queueFacade.enqueue).not.toHaveBeenCalled();
    });

    describe('without coc-server', () => {
        beforeEach(() => { owner = 'node'; });

        it('refuses a new watch, and keeps nothing of it', async () => {
            const infra = await build();
            expect(infra.frontWatches).toBeUndefined();
            await expect(infra.createTrigger('ws_a', CREATE, true)).rejects.toThrow('Pull request watches need CoC\'s Rust server');
            expect(infra.triggerStore.getAll()).toEqual([]);
        });

        it('leaves the stored watches for coc-server, and says that they wait', async () => {
            const infra = await build();
            infra.triggerStore.insert(makeTrigger({ id: 'waiting', nextTickAt: new Date(BASE).toISOString() }));
            const warn = vi.spyOn(getLogger(), 'warn');
            const rows = infra.triggerStore.getAll();
            const next = await build();
            expect(next.triggerStore.getAll()).toEqual(rows);
            expect(warn).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('1 pull request watch(es) are not running'));
            infra.dispose();
        });
    });
});
