import { describe, expect, it, vi } from 'vitest';
import type { AIProcess, QueuedTask } from '@plusplusoneplusplus/forge';
import { endForceFailed, STILL_RUNNING, type TaskWork } from '../../../src/server/processes/end-force-failed';
import { createMockProcessStore } from '../helpers/mock-process-store';

const task = { id: 't1', processId: 'queue_t1', config: {} } as unknown as QueuedTask;

function setup(stopping = true) {
    const store = createMockProcessStore({
        initialProcesses: [{ id: 'queue_t1', type: 'chat', status: 'running', promptPreview: '', fullPrompt: '', startTime: new Date() } as AIProcess],
    });
    let end!: () => void;
    const ended = new Promise<void>(resolve => { end = resolve; });
    const work: TaskWork = { stopTaskWork: vi.fn(() => ({ ended, stopping })) };
    const chat = async () => {
        const { status, error } = (await store.getProcess('queue_t1'))!;
        return [status, error];
    };
    return { store, work, end, chat };
}

describe('endForceFailed', () => {
    it('fails the chat at once, and again when its stopped work settled it otherwise', async () => {
        const { store, work, end, chat } = setup();
        const done = endForceFailed(work, store, task, 'Lost');
        await vi.waitFor(() => expect(work.stopTaskWork).toHaveBeenCalledWith(task));
        expect(await chat()).toEqual(['failed', 'Lost']);
        await store.updateProcess('queue_t1', { status: 'cancelled' });
        end();
        await done;
        expect(await chat()).toEqual(['failed', 'Lost']);
    });

    it('says so while the work goes on after the stop, and no longer once it has ended', async () => {
        const { store, work, end, chat } = setup();
        await endForceFailed(work, store, task, 'Lost.', 20);
        expect(await chat()).toEqual(['failed', `Lost. ${STILL_RUNNING}`]);
        end();
        await vi.waitFor(async () => expect(await chat()).toEqual(['failed', 'Lost.']));
    });

    it('says without waiting that work which cannot be stopped goes on', async () => {
        const { store, work, chat } = setup(false);
        await endForceFailed(work, store, task, 'Lost');
        expect(await chat()).toEqual(['failed', `Lost. ${STILL_RUNNING}`]);
    });

    it('leaves a chat alone that has gone on with a new message', async () => {
        const { store, work, end, chat } = setup();
        const done = endForceFailed(work, store, task, 'Lost');
        await vi.waitFor(() => expect(work.stopTaskWork).toHaveBeenCalled());
        await store.updateProcess('queue_t1', { status: 'running', error: undefined });
        end();
        await done;
        expect(await chat()).toEqual(['running', undefined]);
    });

    it('finishes the reply of a chat nothing runs for any more', async () => {
        const { store, chat } = setup();
        await store.updateProcess('queue_t1', { conversationTurns: [{ role: 'assistant', content: 'Half', streaming: true, turnIndex: 0, timestamp: new Date(), timeline: [] }] });
        await endForceFailed({ stopTaskWork: () => undefined }, store, task, 'Lost');
        expect(await chat()).toEqual(['failed', 'Lost']);
        expect((await store.getProcess('queue_t1'))?.conversationTurns).toMatchObject([{ content: 'Half', interrupted: true }]);
    });
});
