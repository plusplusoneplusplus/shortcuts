/**
 * coc-server says when a task is over, a moment after its turn ended in Node.
 * A message sent in between waits in the chat, and must get its turn then.
 */
import { TaskQueueManager, type CreateTaskInput, type ProcessStore } from '@plusplusoneplusplus/forge';
import { beforeEach, expect, it, vi } from 'vitest';
import { createFrontQueue } from '../../src/server/queue/front-queue';
import type { QueueLink } from '../../src/server/queue/queue-link';
import type { QueueRouteContext } from '../../src/server/routes/queue-shared';

const recoverPendingMessages = vi.fn(async () => undefined);
let manager: TaskQueueManager;
let waiting: object[];

beforeEach(() => {
    recoverPendingMessages.mockClear();
    manager = new TaskQueueManager();
    waiting = [{ id: 'm1', content: 'and this?' }];
});

/** End a chat's task as coc-server does. */
async function end(op: string, payload: object = {}): Promise<void> {
    const store = { getProcess: async () => ({ id: 'chat', metadata: { workspaceId: 'ws' }, pendingMessages: waiting }) } as unknown as ProcessStore;
    const queue = createFrontQueue({ bridge: { recoverPendingMessages }, store, state: {} } as unknown as QueueRouteContext, {} as Parameters<typeof createFrontQueue>[1]);
    const link = { managerOf: () => manager, stored: async () => undefined } as unknown as QueueLink;
    const id = manager.enqueue({ type: 'chat', payload, config: {}, processId: 'chat' } as unknown as CreateTaskInput);
    manager.markStarted(id);
    expect(await queue.change(link, { queue: 1, op, args: [id, op === 'markFailed' ? 'broke' : null] })).toBeDefined();
    await new Promise(resolve => setImmediate(resolve));
}

it('takes up a message that came between the turn and the end of its task', async () => {
    await end('markCompleted');
    await end('markFailed', { processId: 'chat' });
    expect(recoverPendingMessages.mock.calls).toEqual([['ws', 'chat'], ['ws', 'chat']]);
});

it('leaves a chat alone where nothing waits, or whose first turn failed', async () => {
    await end('markFailed');
    waiting = [];
    await end('markCompleted');
    expect(recoverPendingMessages).not.toHaveBeenCalled();
});
