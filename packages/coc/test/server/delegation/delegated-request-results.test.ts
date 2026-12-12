/**
 * Sentinel post-mode result return: each tracked `send_to_conversation` post into an
 * existing chat reserves its own delegated job, and that request's terminal result
 * (not the chat's first or latest turn) is recorded for the parent's review.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskQueueManager, type AIProcess, type CreateTaskInput } from '@plusplusoneplusplus/forge';
import { createMockProcessStore, createProcessFixture } from '../../helpers/mock-process-store';
import { DelegatedJobStore } from '../../../src/server/delegation/delegated-job-store';
import { DelegatedJobResults } from '../../../src/server/delegation/delegated-job-results';
import { createSendToConversationTool } from '../../../src/server/llm-tools/send-to-conversation-tool';
import { createSendMessageCapability } from '../../../src/server/processes/send-message-capability';
import { pendingMessageTask } from '../../../src/server/processes/queued-pending-message';
import { sharedTestDatabase } from '../../helpers/test-database';

const parentWorkspace = 'ws-parent';
const childWorkspace = 'ws-child';
const parentId = 'queue_sentinel';
const childId = 'chat-child';
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('Sentinel post-mode per-request results', () => {
    let dataDir: string;
    let jobs: DelegatedJobStore;
    let queue: TaskQueueManager;
    let store: ReturnType<typeof createMockProcessStore>;
    let services: DelegatedJobResults[];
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

    function results() {
        const service = new DelegatedJobResults({ jobs, store, queue });
        services.push(service);
        return service;
    }

    function tool(parentProcessId = parentId) {
        const bridge = {
            enqueue, steerProcess,
            findTaskByProcessId: vi.fn(() => running),
            getTask: (id: string) => queue.getTask(id),
        };
        const sendMessage = createSendMessageCapability(store as any, bridge as any, { jobs, enabled: () => enabled });
        return createSendToConversationTool({
            runtime: { serverIdentity: 'installation' }, store: store as any, workspaceId: parentWorkspace,
            enqueueChat: vi.fn(), sendMessage, parentProcessId,
        }).tool;
    }

    function rows() {
        return new DelegatedJobStore(sharedTestDatabase(dataDir), dataDir).list(parentWorkspace);
    }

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
                id: `request:${requestId}`, title: 'Follow-up',
                parent: { workspaceId: parentWorkspace, processId: parentId },
                child: { workspaceId: childWorkspace, processId: childId, requestId },
            });
        }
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
            expect(rows()[0].terminal?.result).toMatchObject({ outcome: 'failed', reason: 'provider down' });
        });
    });
});
