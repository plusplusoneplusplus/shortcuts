import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskQueueManager, toQueueProcessId, type CreateTaskInput } from '@plusplusoneplusplus/forge';
import { createMockProcessStore } from '../../helpers/mock-process-store';
import { DelegatedJobStore } from '../../../src/server/delegation/delegated-job-store';
import { createSentinelDelegationEnqueue } from '../../../src/server/delegation/sentinel-delegation-enqueue';
import { createSendToConversationTool } from '../../../src/server/llm-tools/send-to-conversation-tool';
import { launchRalphSession } from '../../../src/server/ralph/ralph-launch-service';
import { sharedTestDatabase } from '../../helpers/test-database';

const parentId = 'queue_parent';
const parentWorkspace = 'ws-parent';
const childWorkspace = 'ws-child';

describe('Sentinel delegation admission', () => {
    let dataDir: string;
    let jobs: DelegatedJobStore;
    let queue: TaskQueueManager;
    let store: ReturnType<typeof createMockProcessStore>;
    let admit: ReturnType<typeof createSentinelDelegationEnqueue>;
    let enqueue: ReturnType<typeof vi.fn>;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentinel-delegation-'));
        jobs = new DelegatedJobStore(sharedTestDatabase(dataDir), dataDir);
        queue = new TaskQueueManager();
        store = createMockProcessStore();
        await store.addProcess({
            id: parentId, type: 'chat', status: 'running', promptPreview: 'Dispatch', startTime: new Date(),
            metadata: { workspaceId: parentWorkspace, provider: 'copilot', mode: 'sentinel' },
        });
        store.getWorkspaces = vi.fn().mockResolvedValue([
            { id: parentWorkspace, rootPath: path.join(dataDir, 'parent') },
            { id: childWorkspace, rootPath: path.join(dataDir, 'child') },
        ]);
        admit = createSentinelDelegationEnqueue({ store, jobs, hasTask: id => !!queue.getTask(id), getTask: id => queue.getTask(id) });
        enqueue = vi.fn(async (input: CreateTaskInput) => queue.enqueue(input));
    });

    afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    function input(): CreateTaskInput {
        return {
            type: 'chat', priority: 'normal', displayName: 'Fix search',
            payload: { kind: 'chat', mode: 'autopilot', workspaceId: childWorkspace,
                context: { spawnedFromProcessId: parentId } },
        };
    }

    it('guards direct dispatch before receipt registration or queue side effects', async () => {
        const guard = vi.fn(async () => { throw new Error('Needs explicit dependency approval'); });
        const guarded = createSentinelDelegationEnqueue({ store, jobs, hasTask: () => false, guardTracked: guard });
        await expect(guarded(input(), enqueue)).rejects.toThrow('dependency approval');
        expect(jobs.list(parentWorkspace)).toEqual([]);
        expect(enqueue).not.toHaveBeenCalled();
        // A forged tracked token cannot escape by deleting the spawned-parent field.
        const direct = input();
        direct.payload.context = { sentinelTodoTracking: { owner: { workspaceId: parentWorkspace, processId: parentId }, itemId: 'dependent' } };
        await expect(guarded(direct, enqueue)).rejects.toThrow();
        expect(guard).toHaveBeenCalledTimes(2);
    });

    it('passes tracked owner/item/action context through local and native Ralph tool admission', async () => {
        const tracking = { owner: { workspaceId: parentWorkspace, processId: parentId }, itemId: 'dependent' };
        const taskId = '00000000-0000-4000-8000-000000000001';
        const tool = createSendToConversationTool({ runtime: { serverIdentity: 'local-installation' },
            store, workspaceId: parentWorkspace, parentProcessId: parentId,
            enqueueChat: task => admit(task, enqueue),
            launchRalph: vi.fn(async request => {
                expect(request).toMatchObject({ requestId: taskId, sentinelTodoTracking: tracking });
                return { ok: true, processId: toQueueProcessId(taskId), sessionId: `ralph-approved-${taskId}` };
            }),
            todoTracking: { check: async () => undefined, prepare: async () => ({ context: tracking, requestId: taskId, dependencyBound: true }),
                link: async () => ({ status: 'tracked', itemId: 'dependent', revision: 4 }) },
        }).tool;
        await tool.handler({ content: 'Approved scope', mode: 'ask', model: 'gpt-5.4', provider: 'copilot', todoItemId: 'dependent', workspaceId: childWorkspace });
        expect(enqueue.mock.calls[0][0]).toMatchObject({ id: taskId, payload: { context: { sentinelTodoTracking: tracking } } });
        await tool.handler({ content: 'Approved scope', mode: 'ralph', model: 'gpt-5.4', provider: 'copilot', todoItemId: 'dependent', workspaceId: childWorkspace });
    });

    it.each(['ask', 'autopilot', 'ralph'] as const)('persists %s tool delegation before taskAdded, across workspaces', async mode => {
        queue.on('taskAdded', (task) => {
            const rows = new DelegatedJobStore(sharedTestDatabase(dataDir), dataDir).list(parentWorkspace);
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({
                id: toQueueProcessId(task.id), title: 'Fix search',
                parent: { workspaceId: parentWorkspace, processId: parentId },
                child: { workspaceId: childWorkspace, processId: toQueueProcessId(task.id) },
            });
            expect(jobs.list(childWorkspace)).toEqual([]);
        });
        const { tool } = createSendToConversationTool({ runtime: { serverIdentity: 'local-installation' },
            store, workspaceId: parentWorkspace, parentProcessId: parentId,
            enqueueChat: task => admit(task, enqueue),
            launchRalph: request => launchRalphSession(request, {
                dataDir, store, bridge: { enqueue: task => admit(task, enqueue) } as any,
            }),
        });
        const result = await tool.handler({ content: 'Fix search', mode, workspaceId: childWorkspace, title: 'Fix search' });
        if ('error' in result) throw new Error(result.error);
        const job = new DelegatedJobStore(sharedTestDatabase(dataDir), dataDir).list(parentWorkspace)[0];
        expect(job.id).toBe(result.processId);
        expect(job.child.sessionId).toBe(mode === 'ralph' ? result.sessionId : undefined);
        expect(job.terminal).toBeUndefined();
    });

    it.each(['autopilot', 'ralph'] as const)('persists %s desktop origin pins only in the private delegation ledger', async mode => {
        const origin = {
            connector: 'teams' as const, chatKey: 'original-chat', threadId: 'original-thread',
            desktopMirror: {
                workspaceId: parentWorkspace, processId: parentId, requestId: 'desktop-request', bindingId: 'opaque-binding',
            },
        };
        queue.on('taskAdded', task => {
            expect(new DelegatedJobStore(sharedTestDatabase(dataDir), dataDir).list(parentWorkspace)[0].messagingOrigin).toEqual(origin);
            expect(task.payload.context.messagingOrigin).toEqual({
                connector: origin.connector, chatKey: origin.chatKey, threadId: origin.threadId,
            });
        });
        const { tool } = createSendToConversationTool({
            store, workspaceId: parentWorkspace, parentProcessId: parentId,
            enqueueChat: task => admit(task, enqueue),
            runtime: { serverIdentity: 'local-installation', messagingOrigin: () => origin, trackMessagingJob: vi.fn() },
            launchRalph: request => launchRalphSession(request, {
                dataDir, store, bridge: { enqueue: task => admit(task, enqueue) } as any,
            }),
        });
        const result = await tool.handler({ content: 'Complete helper', workspaceId: childWorkspace, mode });
        if ('error' in result) throw new Error(result.error);
        expect(new DelegatedJobStore(sharedTestDatabase(dataDir), dataDir).list(parentWorkspace)[0].messagingOrigin).toEqual(origin);
        expect((await store.getProcess(parentId))?.metadata).not.toHaveProperty('messagingOrigin');
    });

    it.each(['whatsapp', 'teams'] as const)('persists tool Ralph %s origin and session before cross-workspace execution', async connector => {
        const origin = { connector, chatKey: 'original-chat', ...(connector === 'teams' ? { threadId: 'original-thread' } : {}) };
        const trackMessagingJob = vi.fn();
        queue.on('taskAdded', task => {
            const job = new DelegatedJobStore(sharedTestDatabase(dataDir), dataDir).list(parentWorkspace)[0];
            expect(job).toMatchObject({
                parent: { workspaceId: parentWorkspace, processId: parentId },
                child: { workspaceId: childWorkspace, processId: toQueueProcessId(task.id), sessionId: task.payload.context.ralph.sessionId },
                messagingOrigin: origin,
            });
            expect(task.payload.context.messagingOrigin).toEqual(origin);
            expect(jobs.list(childWorkspace)).toEqual([]);
        });
        const { tool } = createSendToConversationTool({
            store, workspaceId: parentWorkspace, parentProcessId: parentId,
            runtime: { serverIdentity: 'local-installation', messagingOrigin: () => origin, trackMessagingJob },
            enqueueChat: task => admit(task, enqueue),
            launchRalph: request => launchRalphSession(request, {
                dataDir, store, bridge: { enqueue: task => admit(task, enqueue) } as any,
            }),
        });
        const result = await tool.handler({ content: 'Goal', mode: 'ralph', workspaceId: childWorkspace });
        if ('error' in result) throw new Error(result.error);
        expect(jobs.list(parentWorkspace)[0].child.sessionId).toBe(result.sessionId);
        expect(trackMessagingJob).not.toHaveBeenCalled();
        expect(enqueue).toHaveBeenCalledOnce();
    });

    it.each(['whatsapp', 'teams'] as const)('captures the %s route before child admission and rejects rerouting', async connector => {
        const task = input();
        task.id = 'origin-job';
        const origin = { connector, chatKey: 'original-chat', threadId: 'original-thread' };
        task.payload.context = { spawnedFromProcessId: parentId, messagingOrigin: origin };
        await admit(task, enqueue);
        expect(new DelegatedJobStore(sharedTestDatabase(dataDir), dataDir).list(parentWorkspace)[0].messagingOrigin).toEqual(origin);
        task.payload.context = { spawnedFromProcessId: parentId, messagingOrigin: { ...origin, chatKey: 'new-chat' } };
        await expect(admit(task, enqueue)).rejects.toThrow('another parent or child');
        expect(enqueue).toHaveBeenCalledOnce();
    });

    it('preserves supplied IDs and registers duplicate admission identity once', async () => {
        const task = input();
        task.id = 'reserved';
        const launch = vi.fn(async task => task.id!);
        expect(await admit(task, launch)).toBe('reserved');
        expect(await admit(task, launch)).toBe('reserved');
        expect(jobs.list(parentWorkspace)).toHaveLength(1);
    });

    it.each(['queued', 'running'] as const)('registers a %s Sentinel parent before its first process exists', async status => {
        const id = queue.enqueue({ type: 'chat', repoId: parentWorkspace, priority: 'normal',
            payload: { kind: 'chat', mode: 'sentinel', workspaceId: parentWorkspace } });
        if (status === 'running') queue.markStarted(id);
        const task = input();
        task.payload.context = { spawnedFromProcessId: toQueueProcessId(id) };
        queue.on('taskAdded', child => {
            expect(new DelegatedJobStore(sharedTestDatabase(dataDir), dataDir).list(parentWorkspace)[0]).toMatchObject({
                parent: { workspaceId: parentWorkspace, processId: toQueueProcessId(id) },
                child: { workspaceId: childWorkspace, processId: toQueueProcessId(child.id) },
            });
        });
        await admit(task, enqueue);
        expect(jobs.list(childWorkspace)).toEqual([]);
    });

    it('does not use stale queue history when the parent process is unavailable', async () => {
        const id = queue.enqueue({ type: 'chat', repoId: parentWorkspace, priority: 'normal',
            payload: { kind: 'chat', mode: 'sentinel', workspaceId: parentWorkspace } });
        queue.cancelTask(id);
        const task = input();
        task.payload.context = { spawnedFromProcessId: toQueueProcessId(id) };
        await admit(task, enqueue);
        expect(jobs.list(parentWorkspace)).toEqual([]);
    });

    it('prefers stored parent mode and workspace over its active queue task', async () => {
        queue.enqueue({ id: 'parent', type: 'chat', repoId: childWorkspace, priority: 'normal',
            payload: { kind: 'chat', mode: 'sentinel', workspaceId: childWorkspace } });
        await store.updateProcess(parentId, { metadata: { workspaceId: parentWorkspace, mode: 'ask' } });
        await admit(input(), enqueue);
        expect(jobs.list(parentWorkspace)).toEqual([]);
        expect(jobs.list(childWorkspace)).toEqual([]);
    });

    it.each(['ask', 'autopilot', undefined])('keeps non-Sentinel parent mode %s untracked', async mode => {
        await store.updateProcess(parentId, { metadata: { workspaceId: parentWorkspace, mode } });
        const task = input();
        await admit(task, enqueue);
        expect(task.id).toBeUndefined();
        expect(jobs.list(parentWorkspace)).toEqual([]);
    });

    it('does not register unrelated jobs or missing parents', async () => {
        const task = input();
        task.payload.context = {};
        await admit(task, enqueue);
        task.payload.context = { spawnedFromProcessId: 'missing' };
        await admit(task, enqueue);
        expect(jobs.list(parentWorkspace)).toEqual([]);
    });

    it('fails before admission for a Sentinel missing workspace identity', async () => {
        await store.updateProcess(parentId, { metadata: { mode: 'sentinel' } });
        await expect(admit(input(), enqueue)).rejects.toThrow('workspace identities');
        expect(enqueue).not.toHaveBeenCalled();
    });

    it('fails before admission when durable registration fails', async () => {
        vi.spyOn(jobs, 'register').mockImplementation(() => { throw new Error('disk failure'); });
        await expect(admit(input(), enqueue)).rejects.toThrow('disk failure');
        expect(enqueue).not.toHaveBeenCalled();
    });

    it('atomically settles rejected admission so recovery cannot review it', async () => {
        queue.once('change', () => { throw new Error('persistence failure'); });
        await expect(admit(input(), enqueue)).rejects.toThrow('persistence failure');
        const job = new DelegatedJobStore(sharedTestDatabase(dataDir), dataDir).list(parentWorkspace)[0];
        expect(queue.getTask(job.child.processId.slice('queue_'.length))).toBeUndefined();
        expect(job.terminal).toMatchObject({ result: { outcome: 'failed' }, delivery: { state: 'failed' } });
    });

    it('retains tracking after admitted taskAdded observer failure', async () => {
        queue.on('taskAdded', () => { throw new Error('observer failure'); });
        await expect(admit(input(), enqueue)).rejects.toThrow('observer failure');
        const job = new DelegatedJobStore(sharedTestDatabase(dataDir), dataDir).list(parentWorkspace)[0];
        expect(queue.getTask(job.child.processId.slice('queue_'.length))).toBeDefined();
        expect(job.terminal).toBeUndefined();
    });
});
