/**
 * The trigger infrastructure over an in-memory `SqliteProcessStore` whose
 * database it shares: watches that coc-server keeps are created, reconciled at
 * the start and delivered to their chat here, and a server without coc-server
 * says so instead of keeping a watch that never looks.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getLogger } from '@plusplusoneplusplus/coc-core';
import { SqliteProcessStore, TaskQueueManager } from '@plusplusoneplusplus/forge';
import { createTriggerInfrastructure } from '../../../src/server/infrastructure/trigger-infrastructure';
import { setTriggerStatus } from '../../../src/server/triggers/trigger-ops';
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

        it('refuses a new watch and a resumed one, and keeps nothing of them', async () => {
            const infra = await build();
            expect(infra.frontWatches).toBeUndefined();
            await expect(infra.createTrigger('ws_a', CREATE, true)).rejects.toThrow('Pull request watches need CoC\'s Rust server');
            expect(infra.triggerStore.getAll()).toEqual([]);

            const paused = makeTrigger({ id: 'paused', status: 'paused' });
            infra.triggerStore.insert(paused);
            const context = { store: infra.triggerStore, manager: infra.triggerManager, emit: vi.fn() };
            const before = infra.triggerStore.getById('paused');
            expect(() => setTriggerStatus(context, infra.triggerStore.getById('paused')!, 'active')).toThrow('Pull request watches need');
            expect(infra.triggerStore.getById('paused')).toEqual(before);
            expect(context.emit).not.toHaveBeenCalled();
            await expect(infra.triggerManager.repairNow('paused')).rejects.toThrow('Pull request watches need');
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

    describe('PR repair owner resolution after restart (owner absent from the queue)', () => {
        const OWNER = 'queue_owner-1';

        beforeEach(async () => {
            // A completed owner persisted with a queue-prefixed id; the restarted
            // queue does not hold its task. The PR binding uses the bare task id.
            await store.addProcess({ id: OWNER, type: 'chat', status: 'completed', promptPreview: 'PR owner',
                startTime: new Date(BASE), metadata: { workspaceId: 'ws_a', mode: 'autopilot' } });
            new PullRequestChatBindingStore(store.getDatabase()).bind('origin_1', '43', 'owner-1');
        });

        const repair = (overrides: Partial<Trigger> = {}) => makeTrigger({
            id: 'repair', processId: OWNER, inFlight: true,
            event: { ...makeTrigger().event, prId: '43', repairDelivery: {
                id: 'fix-1', prompt: 'Fix the CI of #43', state: 'pending', attempts: 1,
            } } as Trigger['event'],
            action: { ...makeTrigger().action, processId: OWNER }, ...overrides,
        });

        it('admits the repair through the persisted owner exactly once, even when it is sent again', async () => {
            const { frontWatches, queueFacade } = await build();
            await frontWatches!.deliver(repair());
            // E.g. coc-server stopped before it stored that the chat has the fix.
            await frontWatches!.deliver(repair());
            expect(queueFacade.enqueue).toHaveBeenCalledTimes(1);
            expect(queueFacade.enqueue.mock.calls[0][0]).toMatchObject({ payload: {
                processId: OWNER, prompt: 'Fix the CI of #43', mode: 'autopilot',
                context: { triggerId: 'repair', source: 'trigger', deliveryId: 'fix-1' },
            } });
        });

        it.each([
            ['the trigger workspace differs from the owner', { workspaceId: 'ws_b' }],
            ['the owner conversation is missing', { processId: 'queue_missing',
                action: { type: 'send-message', processId: 'queue_missing', prompt: 'fix', mode: 'autopilot' } }],
        ] as Array<[string, Partial<Trigger>]>)('rejects without admission when %s', async (_label, overrides) => {
            const { frontWatches, queueFacade } = await build();
            await expect(frontWatches!.deliver(repair(overrides))).rejects.toThrow('owner workspace is missing or changed');
            expect(queueFacade.enqueue).not.toHaveBeenCalled();
        });

        it('rejects without admission when the PR is bound to a different conversation', async () => {
            new PullRequestChatBindingStore(store.getDatabase()).bind('origin_1', '43', 'other-task');
            const { frontWatches, queueFacade } = await build();
            await expect(frontWatches!.deliver(repair())).rejects.toThrow();
            expect(queueFacade.enqueue).not.toHaveBeenCalled();
        });
    });
});
