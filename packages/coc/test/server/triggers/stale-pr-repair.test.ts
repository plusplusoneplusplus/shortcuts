/**
 * Outdated CI auto-fix requests: a fix request buffered behind a running turn
 * is re-checked against the PR right before it would run, and dropped (no turn)
 * when a newer commit was pushed or the PR merged/closed.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { NativeDatabase as Database } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore, TaskQueueManager, type PendingMessage, type ProcessStore } from '@plusplusoneplusplus/forge';
import { CLITaskExecutor } from '../../../src/server/queue/queue-executor-bridge';
import { createMockSDKService } from '../../helpers/mock-sdk-service';
import type { CiPrChecksSnapshot } from '../../../src/server/triggers/ci-checks-fetcher';
import { TriggerStore } from '../../../src/server/triggers/trigger-store';
import { findStaleRepairReason } from '../../../src/server/triggers/trigger-watches';
import type { Trigger } from '../../../src/server/triggers/trigger-types';
import { dropStalePrRepairs, triggerWakeOf } from '../../../src/server/processes/stale-pr-repair';

const BASE = Date.parse('2026-01-01T00:00:00.000Z');

function makeTrigger(): Trigger {
    return {
        id: 'trigger_1', workspaceId: 'ws_a', processId: 'proc_a', status: 'active',
        event: {
            type: 'condition-monitor', monitor: 'ci-failure', originId: 'origin_1', prId: '42',
            pollIntervalMs: 60_000, lastSeenChecks: { build: 'success', lint: 'success' }, attemptSha: 'aaa',
            repairDelivery: { id: 'fix-1', prompt: 'fix the CI', state: 'admitted', attempts: 1, headSha: 'aaa' },
        },
        action: { type: 'send-message', processId: 'proc_a', prompt: 'fix the CI', mode: 'autopilot' },
        inFlight: true, createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z',
        lastTickAt: null, nextTickAt: null, revision: 1,
    };
}

/** A chat that is mid-turn, with a watch's fix request waiting behind the turn. */
function harness() {
    const pr = { prStatus: 'open' as CiPrChecksSnapshot['prStatus'], headSha: 'aaa' };
    const pending: PendingMessage[] = [{ id: 'fix', content: 'fix the CI', createdAt: new Date(BASE).toISOString(),
        context: { source: 'trigger', triggerId: 'trigger_1', deliveryId: 'fix-1' } }];
    const store = {
        getProcess: vi.fn(async () => ({ id: 'proc_a', pendingMessages: [...pending] })),
        removePendingMessage: vi.fn(async (_processId: string, id: string) => {
            const index = pending.findIndex(message => message.id === id);
            if (index >= 0) pending.splice(index, 1);
            return [...pending];
        }),
    } as unknown as ProcessStore;
    const triggers = new TriggerStore(new Database(':memory:'));
    triggers.insert(makeTrigger());
    const readPrHead = vi.fn(async () => ({ ...pr }));
    const releaseStaleRepair = vi.fn();
    const judge = {
        findStaleRepairReason: (id: string, deliveryId: string) => findStaleRepairReason({ store: triggers, readPrHead }, id, deliveryId),
        releaseStaleRepair,
    };
    return { pr, pending, store, triggers, readPrHead, releaseStaleRepair, judge };
}

describe('outdated CI auto-fix requests', () => {
    it('names the watch and the delivery of a buffered request', () => {
        expect(triggerWakeOf(harness().pending[0])).toEqual({ triggerId: 'trigger_1', deliveryId: 'fix-1' });
    });

    it('skips a waiting request once a newer commit was pushed', async () => {
        const h = harness();
        h.pr.headSha = 'bbb';
        expect(await dropStalePrRepairs(h.store, 'proc_a', h.judge)).toBe(1);
        expect(h.pending).toHaveLength(0);
        expect(h.releaseStaleRepair).toHaveBeenCalledWith('trigger_1', 'fix-1', expect.stringContaining('newer commit bbb'));
    });

    it('skips a waiting request once the PR merged', async () => {
        const h = harness();
        h.pr.prStatus = 'merged';
        expect(await dropStalePrRepairs(h.store, 'proc_a', h.judge)).toBe(1);
        expect(h.pending).toHaveLength(0);
        expect(h.releaseStaleRepair).toHaveBeenCalledWith('trigger_1', 'fix-1', expect.stringContaining('merged'));
    });

    it('skips a waiting request once the monitor stopped because the PR closed', async () => {
        const h = harness();
        h.triggers.update({ ...h.triggers.getById('trigger_1')!, status: 'disarmed' });
        expect(await dropStalePrRepairs(h.store, 'proc_a', h.judge)).toBe(1);
        expect(h.pending).toHaveLength(0);
        expect(h.readPrHead).not.toHaveBeenCalled();
    });

    it('keeps a request whose head is still the one that failed', async () => {
        const h = harness();
        expect(await dropStalePrRepairs(h.store, 'proc_a', h.judge)).toBe(0);
        expect(h.pending).toHaveLength(1);
        expect(h.releaseStaleRepair).not.toHaveBeenCalled();
    });

    it('keeps the request when the PR cannot be read', async () => {
        const h = harness();
        h.readPrHead.mockRejectedValue(new Error('rate limited'));
        expect(await dropStalePrRepairs(h.store, 'proc_a', h.judge)).toBe(0);
        expect(h.pending).toHaveLength(1);
    });

    it('leaves other buffered messages alone', async () => {
        const h = harness();
        h.pending.push({ id: 'user', content: 'hello', createdAt: new Date(BASE).toISOString() });
        h.pr.headSha = 'bbb';
        expect(await dropStalePrRepairs(h.store, 'proc_a', h.judge, ['user'])).toBe(0);
        expect(await dropStalePrRepairs(h.store, 'proc_a', h.judge)).toBe(1);
        expect(h.pending.map(message => message.id)).toEqual(['user']);
    });
});

describe('draining a buffered fix request after the chat\'s turn', () => {
    let directory: string | undefined;
    let openStore: SqliteProcessStore | undefined;
    afterEach(() => {
        // Windows can't delete the folder while the SQLite file is still open.
        openStore?.close();
        openStore = undefined;
        if (directory) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    async function setup(staleReason: string | undefined) {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-pr-repair-'));
        const store = new SqliteProcessStore({ dbPath: path.join(directory, 'processes.db') });
        openStore = store;
        await store.addProcess({
            id: 'queue_owner', type: 'chat', status: 'completed', promptPreview: 'Open a PR', startTime: new Date(),
            workingDirectory: directory, metadata: { workspaceId: 'ws', provider: 'copilot' },
        });
        await store.appendPendingMessage('queue_owner', {
            id: 'fix', content: 'The CI for PR #42 is failing', createdAt: new Date(BASE).toISOString(),
            context: { source: 'trigger', triggerId: 'trigger_1', deliveryId: 'delivery_1' },
        });
        const judge = {
            findStaleRepairReason: vi.fn(async () => staleReason),
            releaseStaleRepair: vi.fn(),
            onActionComplete: vi.fn(),
        };
        const queue = new TaskQueueManager();
        const executor = new CLITaskExecutor(store, { aiService: createMockSDKService().service,
            runtime: { getTriggerInfra: () => ({ manager: judge } as never) } });
        executor.setQueueManager(queue);
        const drain = () => (executor as unknown as { drainPendingMessages(id: string, taskId: string): Promise<void> })
            .drainPendingMessages('queue_owner', 'prior-turn');
        return { store, judge, queue, drain };
    }

    it('drops an outdated request without creating a turn', async () => {
        const { store, judge, queue, drain } = await setup('a newer commit bbbbbbb was pushed');
        await drain();
        const proc = await store.getProcess('queue_owner');
        expect(proc?.pendingMessages ?? []).toHaveLength(0);
        expect(proc?.conversationTurns ?? []).toHaveLength(0);
        expect(queue.getAll()).toEqual([]);
        expect(judge.findStaleRepairReason).toHaveBeenCalledWith('trigger_1', 'delivery_1');
        expect(judge.releaseStaleRepair).toHaveBeenCalledWith('trigger_1', 'delivery_1', 'a newer commit bbbbbbb was pushed');
    });

    it('runs a request that still applies', async () => {
        const { store, judge, queue, drain } = await setup(undefined);
        await drain();
        expect(queue.getAll()).toHaveLength(1);
        expect((await store.getProcess('queue_owner'))?.conversationTurns).toHaveLength(1);
        expect(judge.releaseStaleRepair).not.toHaveBeenCalled();
    });
});
