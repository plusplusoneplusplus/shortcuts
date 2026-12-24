/**
 * A message that arrives after a turn took up the waiting messages, but before
 * its task is over, must get its turn once the task ends: with the queue in
 * Node, as with the queue in coc-server (see front-queue-waiting-messages).
 * Every kind of message (typed, from another chat or server, scheduled, a
 * thread's result) ends in `appendPendingMessage`, so one buffering path covers all.
 */
import { RepoQueueRegistry, type PendingMessage, type TaskQueueManager } from '@plusplusoneplusplus/forge';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMockSDKService } from '../helpers/mock-sdk-service';
import { createMockProcessStore } from '../helpers/mock-process-store';

const sdkMocks = createMockSDKService();
vi.mock('../../src/agents', async importOriginal => ({
    ...await importOriginal<typeof import('../../src/agents')>(),
    sdkServiceRegistry: { getOrThrow: () => sdkMocks.service },
}));

import { MultiRepoQueueRouter } from '../../src/server/queue/multi-repo-queue-router';

const root = process.cwd();
let store: ReturnType<typeof createMockProcessStore>;
let router: MultiRepoQueueRouter;
let queue: TaskQueueManager;

beforeEach(async () => {
    store = createMockProcessStore();
    router = new MultiRepoQueueRouter(new RepoQueueRegistry(), store, { autoStart: false });
    router.getOrCreateBridge(root);
    queue = router.registry.getQueueForRepo(root);
    await store.addProcess({ id: 'chat', type: 'chat', status: 'completed', startTime: new Date(), promptPreview: '',
        workingDirectory: root, metadata: { workspaceId: 'ws', mode: 'ask' } });
});
afterEach(() => router.dispose());

const message = (id: string, extra: Partial<PendingMessage> = {}): PendingMessage =>
    ({ id, content: id, createdAt: new Date().toISOString(), ...extra });
const settle = () => new Promise(resolve => setTimeout(resolve, 20));
const live = () => queue.getAll().filter(task => ['queued', 'running'].includes(task.status));

/** A turn of the chat that runs, as its task does while the work after the turn goes on. */
function run(payload: object = { processId: 'chat' }): string {
    const id = queue.enqueue({ type: 'chat', processId: 'chat', priority: 'normal', config: {},
        payload: { kind: 'chat', workingDirectory: root, workspaceId: 'ws', ...payload } } as never);
    queue.markStarted(id);
    return id;
}

it('runs a message that arrived while the work after the turn was still going', async () => {
    const id = run();
    await store.appendPendingMessage('chat', message('late'));
    await settle();
    expect(live().map(task => task.id)).toEqual([id]);

    queue.markCompleted(id);
    await settle();

    expect(live().map(task => task.payload.prompt)).toEqual(['late']);
    expect((await store.getProcess('chat'))?.pendingMessages).toEqual([]);
});

it('runs two messages of the gap, in order and once each', async () => {
    const id = run();
    await store.appendPendingMessage('chat', message('first'));
    await store.appendPendingMessage('chat', message('second'));
    queue.markCompleted(id);
    await settle();
    expect(live().map(task => task.payload.prompt)).toEqual(['first']);

    // The task of the first message ends the same way and takes up the next.
    const first = live()[0].id;
    queue.markStarted(first);
    queue.markCompleted(first);
    await settle();
    expect(live().map(task => task.payload.prompt)).toEqual(['second']);
    expect(queue.getAll().filter(task => task.payload.prompt === 'first')).toHaveLength(1);
});

it('does not run a message twice when the normal drain takes it up at the same moment', async () => {
    const id = run();
    await store.appendPendingMessage('chat', message('late'));
    queue.markCompleted(id);
    await router.recoverPendingMessages('ws', 'chat');
    await settle();
    expect(queue.getAll().filter(task => task.payload.prompt === 'late')).toHaveLength(1);
});

it('does not run a message twice whose task is already queued', async () => {
    const id = run();
    await store.appendPendingMessage('chat', message('receipt', { relayRequestId: 'receipt' }));
    queue.enqueue({ id: 'receipt', type: 'chat', processId: 'chat', priority: 'normal', config: {},
        payload: { kind: 'chat', workingDirectory: root, workspaceId: 'ws', processId: 'chat' } } as never);
    queue.markCompleted(id);
    await settle();
    expect(queue.getAll().filter(task => task.id === 'receipt')).toHaveLength(1);
    expect(live()).toHaveLength(1);
});

it('drops a message a steer already delivered and runs the next one', async () => {
    const id = run();
    const proc = await store.getProcess('chat');
    await store.updateProcess('chat', { conversationTurns: [...(proc?.conversationTurns ?? []),
        { role: 'user', content: 'steered', timestamp: new Date(), turnIndex: 0, timeline: [], steered: true, optimisticId: 'steered' }] } as never);
    await store.appendPendingMessage('chat', message('steered'));
    await store.appendPendingMessage('chat', message('queued'));
    queue.markCompleted(id);
    await settle();
    expect(live().map(task => task.payload.prompt)).toEqual(['queued']);
});

it('leaves messages behind a failed first turn and behind a cancelled turn', async () => {
    const first = run({});
    await store.appendPendingMessage('chat', message('late'));
    queue.markFailed(first, 'broke');
    const cancelled = run();
    queue.cancelTask(cancelled);
    await settle();
    expect(live()).toEqual([]);
    expect((await store.getProcess('chat'))?.pendingMessages).toHaveLength(1);
});
