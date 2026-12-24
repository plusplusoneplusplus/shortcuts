/**
 * Per-request result return through normal cross-project delivery and recovery of
 * retained registrations. Results belong to the requested turn, not the chat's
 * first or latest turn.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskQueueManager, type AIProcess, type CreateTaskInput } from '@plusplusoneplusplus/forge';
import { createMockProcessStore, createProcessFixture } from '../../helpers/mock-process-store';
import { DelegatedJobStore, DELEGATED_JOBS_COLLECTION, type DelegatedJob } from '../../../src/server/delegation/delegated-job-store';
import { DocumentCollection } from '@plusplusoneplusplus/coc-native';
import { DelegatedJobResults } from '../../../src/server/delegation/delegated-job-results';
import { createSendToConversationTool } from '../../../src/server/llm-tools/send-to-conversation-tool';
import { createSendMessageTools } from '../../../src/server/llm-tools/send-message-tool';
import { DelegatedJobReviews } from '../../../src/server/delegation/delegated-job-reviews';
import { parseThreadResultPayload } from '@plusplusoneplusplus/coc-shared/coc';
import { ProcessLifecycleRunner } from '../../../src/server/executors/process-lifecycle-runner';
import { createSendMessageCapability } from '../../../src/server/processes/send-message-capability';
import { pendingMessageTask } from '../../../src/server/processes/queued-pending-message';
import { ProcessMessageDeliveryService } from '../../../src/server/processes/process-message-delivery-service';
import { sharedTestDatabase } from '../../helpers/test-database';

const parentWorkspace = 'ws-parent';
const childWorkspace = 'ws-child';
const parentId = 'queue_sentinel';
const childId = 'chat-child';
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('delegated per-request results', () => {
    let dataDir: string;
    let jobs: DelegatedJobStore;
    let queue: TaskQueueManager;
    let store: ReturnType<typeof createMockProcessStore>;
    let services: { dispose(): void }[];
    let enabled: boolean;
    let running: { id: string; type: string; status: string } | undefined;
    let enqueue: ReturnType<typeof vi.fn>;
    let steerProcess: ReturnType<typeof vi.fn>;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delegated-requests-'));
        jobs = new DelegatedJobStore(sharedTestDatabase(dataDir), dataDir);
        queue = new TaskQueueManager();
        store = createMockProcessStore();
        store.getWorkspaces = vi.fn().mockResolvedValue([{ id: parentWorkspace }, { id: childWorkspace }]);
        await store.addProcess(createProcessFixture({ id: parentId, metadata: { workspaceId: parentWorkspace, mode: 'sentinel' } }));
        await child();
        services = [];
        enabled = true;
        running = undefined;
        enqueue = vi.fn(async (input: CreateTaskInput) => queue.enqueue(input));
        steerProcess = vi.fn(async () => true);
    });

    afterEach(() => {
        services.forEach(service => service.dispose());
        fs.rmSync(dataDir, { recursive: true, force: true });
        vi.restoreAllMocks();
    });

    async function child(overrides: Partial<AIProcess> = {}) {
        await store.addProcess(createProcessFixture({
            id: childId, status: 'completed', conversationTurns: [],
            metadata: { workspaceId: childWorkspace, mode: 'autopilot', type: 'chat' }, ...overrides,
        }));
    }

    function results(onResult?: (job: DelegatedJob) => Promise<void>) {
        const service = new DelegatedJobResults({ jobs, store, queue, onResult });
        services.push(service);
        return service;
    }

    function tool(parentProcessId = parentId) {
        const bridge = {
            enqueue, steerProcess,
            findTaskByProcessId: vi.fn(() => running),
            getTask: (id: string) => queue.getTask(id),
        };
        const sendMessage = createSendMessageCapability(store as any, bridge as any);
        return createSendToConversationTool({
            runtime: { serverIdentity: 'installation' }, store: store as any, workspaceId: parentWorkspace,
            enqueueChat: vi.fn(), sendMessage, parentProcessId,
        }).tool;
    }

    function rows() {
        return new DelegatedJobStore(sharedTestDatabase(dataDir), dataDir).list(parentWorkspace);
    }

    describe('normal cross-project message results', () => {
        const limit = "You've hit your weekly limit · resets 3am (UTC)";
        const notice = 'Provider usage limit reached. Resets at 3am (UTC). Send a follow-up after the reset to retry.';

        beforeEach(async () => {
            await store.updateProcess(parentId, { metadata: { workspaceId: parentWorkspace, mode: 'ask' } });
        });

        async function send() {
            const bridge = {
                enqueue, steerProcess, findTaskByProcessId: vi.fn(() => running),
                getTask: (id: string) => queue.getTask(id),
            };
            const tools = createSendMessageTools({
                store, workspaceId: parentWorkspace, parentProcessId: parentId, enqueueChat: vi.fn(),
                sendMessage: createSendMessageCapability(store, bridge as never),
                runtime: {
                    serverIdentity: jobs.serverIdentity,
                    workspaceDirectory: {
                        list: vi.fn().mockResolvedValue({ entries: [
                            { id: parentWorkspace, name: 'Alpha', type: 'group', server: 'local', online: true },
                            { id: childWorkspace, name: 'Beta', type: 'group', server: 'local', online: true },
                        ], servers: [] }),
                        listRemoteChats: vi.fn(), startRemoteChat: vi.fn(),
                    },
                    projectMessages: {
                        orchestrator: async () => childId,
                        register: job => { jobs.register(job); },
                        abandon: vi.fn(),
                    },
                },
            });
            const reply = await tools.sendMessage.handler!({ project: childWorkspace, content: 'Read-only handoff' },
                { sessionId: 's', toolCallId: 'c', toolName: 'send_message', arguments: {} } as never);
            expect(reply).not.toHaveProperty('error');
            const job = rows()[0];
            const task = queue.getQueued()[0];
            expect(task.payload.relayRequestId).toBe(job.id);
            expect(job.child).toEqual({ workspaceId: childWorkspace, processId: childId, requestId: job.id });
            return { job, task, reply };
        }

        it('returns the persisted quota failure through send, execution, queue and product receipt JSON', async () => {
            await child({ conversationTurns: Array.from({ length: 12 }, (_, turnIndex) => ({
                role: turnIndex % 2 ? 'assistant' as const : 'user' as const,
                content: 'Unrelated earlier history', turnIndex, timestamp: new Date(),
            })) });
            const delivery = new ProcessMessageDeliveryService({ store, bridge: {
                enqueue, getTask: (id: string) => queue.getTask(id), findTaskByProcessId: () => undefined,
            } as never });
            const reviews = new DelegatedJobReviews({ jobs, store, queue, delivery });
            services.push(reviews);
            const service = results(job => reviews.schedule(job));
            const { job, task, reply } = await send();
            expect(reply).toMatchObject({ turnIndex: 12, delivery: 'queued', thread: childId,
                resultDelivery: { status: 'tracked', jobId: job.id } });
            const runner = new ProcessLifecycleRunner(store, undefined, vi.fn());
            queue.markStarted(task.id);
            const execution = await runner.run(task, {
                cancelledTasks: new Set(), getWorkingDirectoryFn: () => undefined, executeByTypeFn: vi.fn(),
                executeFollowUpFn: async () => {
                    await store.appendConversationTurn(childId, turnIndex => ({
                        role: 'assistant', content: limit, interrupted: true, interruptionReason: limit,
                        timestamp: new Date(), turnIndex,
                    }));
                    await store.updateProcess(childId, { status: 'failed', error: limit });
                },
            });
            expect(execution.success).toBe(false);
            queue.markFailed(task.id, execution.error!);
            await vi.waitFor(() => expect(rows()[0].terminal?.delivery.state).toBe('queued'));
            const process = await store.getProcess(childId);
            expect(process?.status).toBe('failed');
            expect(process?.conversationTurns).toHaveLength(14);
            expect(process?.conversationTurns?.[12].relayRequestId).toBe(job.id);
            const receiptId = rows()[0].terminal?.delivery.receiptId;
            const parent = await store.getProcess(parentId);
            const receipt = parent?.conversationTurns?.find(turn => turn.role === 'user' && turn.relayRequestId === receiptId);
            expect(receipt).toBeDefined();
            const report = parseThreadResultPayload(receipt!.content);
            expect(report).toMatchObject({
                outcome: 'failed', summary: notice, reason: notice,
                thread: { serverIdentity: jobs.serverIdentity, workspaceId: childWorkspace,
                    processId: childId, threadId: job.id },
            });
            expect(JSON.stringify(report)).not.toContain('Unrelated earlier history');
            const original = rows()[0];
            await service.restore();
            expect(rows()[0]).toEqual(original);
        });

        it.each([false, true])('recovers false completed history using bounded persisted failure (closed=%s)', async closed => {
            const { job, task } = await send();
            queue.markStarted(task.id);
            queue.markCompleted(task.id);
            await child({ status: closed ? 'completed' : 'failed', error: closed ? undefined : limit,
                result: 'Unrelated result', conversationTurns: [
                    { role: 'user', content: 'Read-only handoff', relayRequestId: job.id, turnIndex: 12, timestamp: new Date() },
                    { role: 'assistant', content: 'private partial output', interrupted: true,
                        interruptionReason: `${limit}; token=secret`, turnIndex: 13, timestamp: new Date() },
                    ...(closed ? [
                        { role: 'user' as const, content: 'Later request', turnIndex: 14, timestamp: new Date() },
                        { role: 'assistant' as const, content: 'Later answer', turnIndex: 15, timestamp: new Date() },
                    ] : []),
                ],
            });
            await results().restore();
            expect(rows()[0].terminal?.result).toMatchObject({ outcome: 'failed', summary: notice, reason: notice });
            expect(JSON.stringify(rows()[0].terminal)).not.toMatch(/secret|private|Later|Unrelated/);
        });

        it('waits for the matching queued request despite a stale process failure', async () => {
            const { job } = await send();
            await child({ status: 'failed', error: limit });
            await results().restore();
            expect(rows()[0].child.requestId).toBe(job.id);
            expect(rows()[0].terminal).toBeUndefined();
        });
    });

    it.each([
        ['the flag is off', async () => { enabled = false; }, parentId],
        ['the parent is not a Sentinel', async () => {
            await store.addProcess(createProcessFixture({ id: 'plain', metadata: { workspaceId: parentWorkspace, mode: 'ask' } }));
        }, 'plain'],
        ['the target is a Sentinel', async () => {
            await child({ metadata: { workspaceId: childWorkspace, mode: 'sentinel', type: 'chat' } });
        }, parentId],
        ['the Sentinel posts to itself', async () => {
            await store.addProcess(createProcessFixture({ id: childId, status: 'completed', conversationTurns: [],
                metadata: { workspaceId: parentWorkspace, mode: 'sentinel', type: 'chat' } }));
        }, childId],
    ])('keeps untracked behavior when %s', async (_name, arrange, parent) => {
        await arrange();
        running = { id: 'current', type: 'chat', status: 'running' };
        const reply = await tool(parent).handler({ processId: childId, content: 'Hi', deliveryMode: 'steer' }) as any;
        expect(reply.error).toBeUndefined();
        expect(reply.resultDelivery).toBeUndefined();
        expect(steerProcess).toHaveBeenCalled();
        expect(rows()).toEqual([]);
    });

    describe('startup recovery', () => {
        function register(requestId = 'req-1') {
            return jobs.register({
                id: `request:${requestId}`, kind: 'project-message', title: 'Follow-up',
                parent: { workspaceId: parentWorkspace, processId: parentId },
                child: { workspaceId: childWorkspace, processId: childId, requestId },
            });
        }
        function finish(id: string, outcome: 'completed' | 'failed', extra: Record<string, unknown> = {}, workspaceId = childWorkspace) {
            queue.enqueue({ id, processId: childId, type: 'chat', priority: 'normal', repoId: workspaceId,
                payload: { kind: 'chat', processId: childId, workspaceId, relayRequestId: 'req-1', ...extra } });
            queue.markStarted(id);
            if (outcome === 'completed') queue.markCompleted(id, 'Task answer');
            else queue.markFailed(id, new Error('provider down'));
        }

        it('records the result when the request task ends', async () => {
            register(); results();
            await child({ status: 'completed', conversationTurns: turns() as any });
            finish('pending-x', 'completed');
            await vi.waitFor(() => expect(rows()[0].terminal?.result).toMatchObject({ outcome: 'completed', summary: 'Task answer' }));
        });

        it('never settles a request from a Ralph step or another workspace', async () => {
            register(); const service = results();
            finish('ralph-step', 'completed', { mode: 'ralph', context: { ralph: { sessionId: 'session', currentIteration: 1 } } });
            finish('foreign', 'completed', {}, 'foreign');
            await flush(); await flush();
            expect(rows()[0].terminal).toBeUndefined();
            service.dispose();
        });

        it('never settles a message sent to another server from colliding local process and task IDs', async () => {
            jobs.register({
                id: 'req-1', kind: 'project-message', title: 'Remote message',
                parent: { workspaceId: parentWorkspace, processId: parentId },
                child: { workspaceId: childWorkspace, processId: childId, serverId: 'connection-alias', requestId: 'req-1' },
                remote: { originServerIdentity: jobs.serverIdentity, serverIdentity: 'remote-owner', requestId: 'req-1', kind: 'follow-up' },
            });
            const service = results();
            await child({ status: 'completed', conversationTurns: turns(
                { role: 'assistant', content: 'Local answer with colliding IDs', turnIndex: 3, timeline: [] },
            ) as any });
            finish('pending-x', 'completed');
            await flush();
            await service.restore();
            expect(rows()[0].terminal).toBeUndefined();
        });

        it('recovers other workspaces despite a corrupt ledger', async () => {
            register();
            await child({ status: 'completed', conversationTurns: turns(
                { role: 'assistant', content: 'Request answer', turnIndex: 3, timeline: [] },
            ) as any });
            const ledgers = new DocumentCollection<unknown>(sharedTestDatabase(dataDir), DELEGATED_JOBS_COLLECTION);
            ledgers.put('bad-workspace', 'ledger', ['broken']);
            store.getWorkspaces = vi.fn().mockResolvedValue([{ id: 'bad-workspace' }, { id: parentWorkspace }]);
            const log = vi.spyOn(console, 'error').mockImplementation(() => {});
            await results().restore();
            expect(rows()[0].terminal?.result.summary).toBe('Request answer');
            expect(log).toHaveBeenCalled();
            expect(ledgers.get('bad-workspace', 'ledger')).toEqual(['broken']);
        });

        it('retries a failed result write on recovery', async () => {
            register(); const service = results();
            await child({ status: 'completed', conversationTurns: turns(
                { role: 'assistant', content: 'Retryable answer', turnIndex: 3, timeline: [] },
            ) as any });
            const log = vi.spyOn(console, 'error').mockImplementation(() => {});
            vi.spyOn(jobs, 'recordResult').mockImplementationOnce(() => { throw new Error('disk failure'); });
            finish('pending-x', 'completed');
            await vi.waitFor(() => expect(log).toHaveBeenCalled());
            expect(rows()[0].terminal).toBeUndefined();
            await service.restore();
            expect(rows()[0].terminal?.result.summary).toBe('Task answer');
        });

        it('stops listening for task ends when disposed', async () => {
            register(); const service = results();
            service.dispose();
            for (const event of ['taskCompleted', 'taskFailed', 'taskCancelled']) expect(queue.listenerCount(event)).toBe(0);
            finish('pending-x', 'completed');
            await flush();
            expect(rows()[0].terminal).toBeUndefined();
        });
        const turns = (...extra: any[]) => [
            { role: 'user', content: 'Earlier', turnIndex: 0, timeline: [] },
            { role: 'assistant', content: 'Earlier answer', turnIndex: 1, timeline: [] },
            { role: 'user', content: 'Follow-up', relayRequestId: 'req-1', turnIndex: 2, timeline: [] },
            ...extra,
        ];

        it('records the answer to that request even when later turns exist', async () => {
            register();
            await child({ status: 'completed', conversationTurns: turns(
                { role: 'assistant', content: 'Request answer', turnIndex: 3, timeline: [] },
                { role: 'user', content: 'Later', turnIndex: 4, timeline: [] },
                { role: 'assistant', content: 'Later answer', turnIndex: 5, timeline: [] },
            ) as any });
            await results().restore();
            expect(rows()[0].terminal?.result).toMatchObject({ outcome: 'completed', summary: 'Request answer' });
        });

        it('waits while the request is still buffered or still running', async () => {
            register();
            await child({ status: 'running', conversationTurns: [], pendingMessages: [
                { id: 'req-1', relayRequestId: 'req-1', content: 'Follow-up', createdAt: new Date().toISOString() },
            ] as any });
            await results().restore();
            expect(rows()[0].terminal).toBeUndefined();

            await child({ status: 'running', conversationTurns: turns() as any });
            await results().restore();
            expect(rows()[0].terminal).toBeUndefined();
        });

        it('settles a request whose turn and task are gone as unavailable', async () => {
            register();
            await child({ status: 'completed', conversationTurns: [] });
            await results().restore();
            expect(rows()[0].terminal).toMatchObject({
                result: { outcome: 'failed', summary: 'The follow-up request is unavailable after restart.' },
                delivery: { state: 'failed' },
            });
        });

        it('settles from a terminal history task carrying the request correlation', async () => {
            register();
            const id = queue.enqueue({ id: 'pending-x', processId: childId, type: 'chat', priority: 'normal', repoId: childWorkspace,
                payload: { kind: 'chat', processId: childId, workspaceId: childWorkspace, relayRequestId: 'req-1' } });
            queue.markStarted(id);
            queue.markFailed(id, new Error('provider down'));
            await results().restore();
            expect(rows()[0].terminal?.result).toMatchObject({ outcome: 'failed', reason: 'This request could not be completed.' });
        });

        it.each([undefined, "You've hit your weekly limit · resets 3am (UTC)"])('recovers a failed quota notice without interruption markers (error=%s)', async error => {
            register();
            const limit = "You've hit your weekly limit · resets 3am (UTC)";
            await child({ status: 'failed', error, conversationTurns: turns(
                { role: 'assistant', content: limit, turnIndex: 3, timeline: [] },
            ) as any });
            await results().restore();
            expect(rows()[0].terminal?.result).toMatchObject({
                outcome: 'failed',
                summary: 'Provider usage limit reached. Resets at 3am (UTC). Send a follow-up after the reset to retry.',
            });
        });

        it('does not apply a later process failure to a completed request', async () => {
            register();
            await child({ status: 'failed', error: 'Later private error', conversationTurns: turns(
                { role: 'assistant', content: 'Requested answer', turnIndex: 3, timeline: [] },
                { role: 'user', content: 'Later request', turnIndex: 4, timeline: [] },
                { role: 'assistant', content: 'Error: later private error', turnIndex: 5, timeline: [] },
            ) as any });
            await results().restore();
            expect(rows()[0].terminal?.result).toMatchObject({ outcome: 'completed', summary: 'Requested answer' });
            expect(rows()[0].terminal?.result.reason).toBeUndefined();
        });

        it('does not borrow earlier output or claim success for an unanswered closed request', async () => {
            register();
            await child({ status: 'completed', result: 'Later result', conversationTurns: turns(
                { role: 'user', content: 'Later request', turnIndex: 3, timeline: [] },
                { role: 'assistant', content: 'Later answer', turnIndex: 4, timeline: [] },
            ) as any });
            await results().restore();
            expect(rows()[0].terminal?.result).toMatchObject({
                outcome: 'failed', summary: 'The delegated request ended without a stored answer.',
            });
        });

        it('ignores a colliding request task and process owned by another workspace', async () => {
            register();
            const id = queue.enqueue({ id: 'foreign', processId: childId, type: 'chat', priority: 'normal', repoId: 'foreign',
                payload: { kind: 'chat', processId: childId, workspaceId: 'foreign', relayRequestId: 'req-1' } });
            queue.markStarted(id);
            queue.markCompleted(id, 'Foreign answer');
            await child({ metadata: { workspaceId: 'foreign' }, result: 'Foreign result', conversationTurns: turns(
                { role: 'assistant', content: 'Foreign answer', turnIndex: 3, timeline: [] },
            ) as any });
            await results().restore();
            expect(rows()[0].terminal).toMatchObject({ result: { outcome: 'failed' }, delivery: { state: 'failed' } });
            expect(JSON.stringify(rows()[0].terminal)).not.toContain('Foreign');
        });
    });
});
