/**
 * A message that arrives after a turn took up the waiting messages, but before
 * its task is over, must get its turn once the task ends: with the queue in
 * Node, as with the queue in coc-server (see front-queue-waiting-messages).
 *
 * Only what differs between the ways a message arrives is tested:
 * - typed, from another chat or server, a thread's result, and a trigger when
 *   the chat is mid-turn all end in `appendPendingMessage` (the delivery
 *   service's `bufferAsPendingMessage`, or the trigger's `bufferPendingMessage`),
 *   which these tests do directly;
 * - a cron tick or a wake-up goes through the bridge's `executeFollowUp`, which
 *   appends the message and queues its task at once: the "task already queued" case.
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

import { createCompletedProcessWithSession } from '../helpers/mock-process-store';
import { processOperationAdmission } from '../../src/server/processes/process-operation-admission';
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
        // As `steerPendingMessagesWhileIdle` records a steer: a copy left in the queue is obsolete.
        { role: 'user', content: 'steered', timestamp: new Date(), turnIndex: 0, steered: true, optimisticId: 'steered',
            timeline: [{ type: 'steering', steeringId: 'steered', timestamp: new Date() }] }] } as never);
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

it.each([
    ['first', ['late']], ['first', ['late', 'later']], ['follow-up', ['late']], ['follow-up', ['late', 'later']],
] as const)('runs the messages sent while the work after the %s turn of a chat is held open, once each and in order (%j)', async (turnKind, sent) => {
    // The work after a follow-up turn (binding its pull requests) holds the task as running.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let holding!: () => void;
    const holdStarted = new Promise<void>(resolve => { holding = resolve; });
    const turnEnded = vi.fn(async () => { holding(); await held; });
    const real = new MultiRepoQueueRouter(new RepoQueueRegistry(), store, {
        autoStart: true,
        runtime: { getTriggerInfra: () => ({ frontWatches: { turnEnded }, autoRepairProjectThreads: () => true }) as never },
    });
    try {
        sdkMocks.resetAll();
        sdkMocks.mockIsAvailable.mockResolvedValue({ available: true });
        const prompts: string[] = [];
        sdkMocks.mockSendMessage.mockImplementation(async (options: { prompt: string }) => {
            // The mode adds a block in front of what was typed.
            prompts.push(options.prompt.split('\n').pop()!);
            return { success: true, response: 'ok', sessionId: 'sess-1', toolCalls: [] };
        });
        const followUp = turnKind === 'follow-up';
        if (followUp) {
            await store.addProcess({ ...createCompletedProcessWithSession('real', 'sess-1'), workingDirectory: root,
                metadata: { workspaceId: 'ws', mode: 'ask' } });
        }
        real.getOrCreateBridge(root);
        const own = real.registry.getQueueForRepo(root);
        const turn = own.enqueue({ type: 'chat', priority: 'normal', config: {},
            ...(followUp ? { processId: 'real' } : {}),
            payload: { kind: 'chat', ...(followUp ? { processId: 'real' } : {}), prompt: 'turn', workingDirectory: root, workspaceId: 'ws' } } as never);

        await holdStarted;
        expect(own.getTask(turn)?.status).toBe('running');
        const chat = followUp ? 'real' : (turnEnded.mock.calls[0] as unknown as [string])[0];
        for (const id of sent) {await store.appendPendingMessage(chat, message(id, { content: `${id} message` }));}
        await settle();
        expect(prompts).toEqual(['turn']);

        release();
        const expected = ['turn', ...sent.map(id => `${id} message`)];
        await vi.waitFor(() => expect(prompts).toEqual(expected), { timeout: 5000 });
        await settle();
        await vi.waitFor(() => expect(own.getAll().filter(task => ['queued', 'running'].includes(task.status))).toEqual([]));
        expect(prompts).toEqual(expected);
        const proc = await store.getProcess(chat);
        expect(proc?.pendingMessages ?? []).toEqual([]);
        expect(proc?.conversationTurns?.filter(t => t.role === 'user').map(t => t.content).slice(-sent.length))
            .toEqual(sent.map(id => `${id} message`));
    } finally {
        release();
        real.dispose();
    }
});

it('runs once a message whose steer is refused only after the task ended', async () => {
    const id = run();
    let refuse!: () => void;
    const steerRefused = new Promise<void>(resolve => { refuse = resolve; });
    let saw!: () => void;
    const sawRunning = new Promise<void>(resolve => { saw = resolve; });
    // A delivery under the chat's lock: it sees the task running, waits for the steer, then buffers.
    const delivery = processOperationAdmission.runExclusive('chat', async () => {
        expect(queue.getTask(id)?.status).toBe('running');
        saw();
        await steerRefused;
        await store.appendPendingMessage('chat', message('refused'));
    });
    await sawRunning;

    queue.markCompleted(id);
    await settle();
    expect(live()).toEqual([]);

    refuse();
    await delivery;
    await settle();
    expect(live().map(task => task.payload.prompt)).toEqual(['refused']);
    expect(queue.getAll().filter(task => task.payload.prompt === 'refused')).toHaveLength(1);
    expect((await store.getProcess('chat'))?.pendingMessages).toEqual([]);
});
