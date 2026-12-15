/**
 * `one-per-item` schedules: repo-event runs on the same PR or issue continue
 * the chat the first run started, while it is a live, idle chat.
 */

import { describe, it, expect, vi } from 'vitest';
import type { RepoEvent } from '@plusplusoneplusplus/coc-shared/coc';
import { repoEventItemKey } from '@plusplusoneplusplus/coc-shared/coc';
import { ScheduleExecutor } from '../../../src/server/schedule/schedule-executor';
import { ScheduleRunHistory } from '../../../src/server/schedule/schedule-run-history';
import { createScheduleItemChats, type ScheduleItemChats } from '../../../src/server/schedule/schedule-item-chats';
import { RepoEventStore } from '../../../src/server/schedule/repo-events/repo-event-store';
import type { ScheduleFire } from '../../../src/server/schedule/schedule-fire';
import type { ScheduleEntry } from '../../../src/server/schedule/schedule-manager-types';
import { createTestDatabase } from '../../helpers/test-database';

function prEvent(number: number, event: RepoEvent['event'] = 'pull_request'): RepoEvent {
    return {
        event, action: 'opened', repo: 'octo/app', number,
        url: `https://github.com/octo/app/pull/${number}`,
        occurredAt: '2026-12-11T09:00:00.000Z', dedupeKey: `${event}:${number}:${Math.random()}`,
    };
}

function eventFire(event: RepoEvent): ScheduleFire {
    return { trigger: 'event', text: '{}', event };
}

function schedule(over: Partial<ScheduleEntry> = {}): ScheduleEntry {
    return {
        id: 'sch_1', name: 'Review PRs', target: 'review.md', params: {}, onFailure: 'notify',
        status: 'active', createdAt: '', events: [{ event: 'pull_request' }], chatPolicy: 'one-per-item', ...over,
    };
}

/** A queue that hands out task ids and never reports progress (no event bus: runs finish at once). */
function fakeQueue() {
    let n = 0;
    return { enqueue: vi.fn((_task: any) => `task_${++n}`) };
}

/** In-memory item chats where every remembered chat is continuable unless marked busy. */
function memoryItemChats(busy = new Set<string>()): ScheduleItemChats & { map: Map<string, string> } {
    const map = new Map<string, string>();
    return {
        map,
        async find(repoId, scheduleId, itemKey) {
            const id = map.get(`${repoId}|${scheduleId}|${itemKey}`);
            return id && !busy.has(id) ? id : undefined;
        },
        remember(repoId, scheduleId, itemKey, processId) {
            map.set(`${repoId}|${scheduleId}|${itemKey}`, processId);
        },
    };
}

function executor(queue: ReturnType<typeof fakeQueue>, itemChats: ScheduleItemChats | null) {
    const exec = new ScheduleExecutor(queue as any, new ScheduleRunHistory(), () => {}, () => {});
    exec.setItemChats(itemChats);
    return exec;
}

describe('repoEventItemKey', () => {
    it('keys PRs and issues by repo and number, and nothing else', () => {
        expect(repoEventItemKey(prEvent(5))).toBe('octo/app#5');
        expect(repoEventItemKey(prEvent(5, 'issues'))).toBe('octo/app#5');
        expect(repoEventItemKey(prEvent(5, 'release'))).toBeUndefined();
        expect(repoEventItemKey(prEvent(5, 'workflow_run'))).toBeUndefined();
    });
});

describe('ScheduleExecutor with one-per-item', () => {
    it('continues the chat of an earlier run on the same PR as a follow-up', async () => {
        const queue = fakeQueue();
        const exec = executor(queue, memoryItemChats());
        const first = await exec.executeRun('ws', schedule(), eventFire(prEvent(5)));
        const second = await exec.executeRun('ws', schedule(), eventFire(prEvent(5)));

        expect(first.processId).toBe('queue_task_1');
        expect(queue.enqueue.mock.calls[0][0].processId).toBeUndefined();
        expect(second.processId).toBe('queue_task_1');
        expect(second.taskId).toBe('task_2');
        const followUp = queue.enqueue.mock.calls[1][0];
        expect(followUp.processId).toBe('queue_task_1');
        expect(followUp.payload).toMatchObject({ kind: 'chat', processId: 'queue_task_1', workspaceId: 'ws' });
        expect(followUp.payload.prompt).toContain('octo/app #5');
        // The chat keeps its own provider and model.
        expect(followUp.payload.provider).toBeUndefined();
        expect(followUp.config).toEqual({});
    });

    it('starts a new chat for another PR', async () => {
        const queue = fakeQueue();
        const exec = executor(queue, memoryItemChats());
        await exec.executeRun('ws', schedule(), eventFire(prEvent(5)));
        const other = await exec.executeRun('ws', schedule(), eventFire(prEvent(6)));
        expect(other.processId).toBe('queue_task_2');
        expect(queue.enqueue.mock.calls[1][0].processId).toBeUndefined();
    });

    it('starts a new chat, which becomes the item chat, when the old one cannot take a turn', async () => {
        const queue = fakeQueue();
        const chats = memoryItemChats(new Set(['queue_task_1']));
        const exec = executor(queue, chats);
        await exec.executeRun('ws', schedule(), eventFire(prEvent(5)));
        const second = await exec.executeRun('ws', schedule(), eventFire(prEvent(5)));
        expect(second.processId).toBe('queue_task_2');
        expect(chats.map.get('ws|sch_1|octo/app#5')).toBe('queue_task_2');
    });

    it('starts a new chat every time without the policy, for non-item events and for API fires', async () => {
        const queue = fakeQueue();
        const chats = memoryItemChats();
        const exec = executor(queue, chats);
        await exec.executeRun('ws', schedule({ chatPolicy: undefined }), eventFire(prEvent(5)));
        await exec.executeRun('ws', schedule({ chatPolicy: undefined }), eventFire(prEvent(5)));
        await exec.executeRun('ws', schedule(), eventFire(prEvent(9, 'release')));
        await exec.executeRun('ws', schedule(), { trigger: 'api', text: 'hi' });
        expect(queue.enqueue.mock.calls.every(call => call[0].processId === undefined)).toBe(true);
        expect(chats.map.size).toBe(0);
    });
});

describe('createScheduleItemChats', () => {
    function setup(proc: Record<string, unknown> | undefined, task?: { status: string }) {
        const store = new RepoEventStore(createTestDatabase());
        const chats = createScheduleItemChats({
            map: store,
            processStore: { getProcess: vi.fn(async () => proc as any) },
            queueManager: { getTask: vi.fn(() => task as any) },
        });
        chats.remember('ws', 'sch_1', 'octo/app#5', 'queue_t1');
        return chats;
    }

    it('returns the remembered chat when it is idle', async () => {
        expect(await setup({ type: 'chat', status: 'completed' }).find('ws', 'sch_1', 'octo/app#5')).toBe('queue_t1');
        expect(await setup({ type: 'chat', status: 'failed' }).find('ws', 'sch_1', 'octo/app#5')).toBe('queue_t1');
    });

    it('returns nothing for an unknown item, or a deleted, archived, busy or non-chat process', async () => {
        expect(await setup({ type: 'chat', status: 'completed' }).find('ws', 'sch_1', 'octo/app#6')).toBeUndefined();
        expect(await setup(undefined).find('ws', 'sch_1', 'octo/app#5')).toBeUndefined();
        expect(await setup({ type: 'chat', status: 'completed', archived: true }).find('ws', 'sch_1', 'octo/app#5')).toBeUndefined();
        expect(await setup({ type: 'chat', status: 'running' }).find('ws', 'sch_1', 'octo/app#5')).toBeUndefined();
        expect(await setup({ type: 'chat', status: 'completed', pendingMessages: [{ id: 'm' }] }).find('ws', 'sch_1', 'octo/app#5')).toBeUndefined();
        expect(await setup({ type: 'chat', status: 'completed' }, { status: 'queued' }).find('ws', 'sch_1', 'octo/app#5')).toBeUndefined();
        expect(await setup({ type: 'run-script', status: 'completed' }).find('ws', 'sch_1', 'octo/app#5')).toBeUndefined();
    });
});

describe('RepoEventStore item chats', () => {
    it('keeps item chats 30 days after their last run and forgets removed schedules', () => {
        let now = Date.parse('2026-12-11T00:00:00Z');
        const store = new RepoEventStore(createTestDatabase(), () => now);
        store.putItemChat('ws', 'a', 'octo/app#1', 'p1');
        store.putItemChat('ws', 'b', 'octo/app#1', 'p2');
        now += 20 * 24 * 60 * 60 * 1000;
        store.putItemChat('ws', 'b', 'octo/app#1', 'p3');
        now += 15 * 24 * 60 * 60 * 1000;
        store.prune();
        expect(store.getItemChat('ws', 'a', 'octo/app#1')).toBeUndefined();
        expect(store.getItemChat('ws', 'b', 'octo/app#1')).toBe('p3');
        store.removeSchedule('ws', 'b');
        expect(store.getItemChat('ws', 'b', 'octo/app#1')).toBeUndefined();
    });
});
