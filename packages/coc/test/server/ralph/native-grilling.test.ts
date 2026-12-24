import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRepoDataPath, TaskQueueManager, type AIProcess, type CreateTaskInput } from '@plusplusoneplusplus/forge';
import { createMockProcessStore, createProcessFixture } from '../../helpers/mock-process-store';
import { buildRalphGrillingSubmission } from '@plusplusoneplusplus/coc-shared/coc';
import { prepareRalphGrilling, reconcileRalphGoal, projectRalphGrillingMetadata } from '../../../src/server/ralph/grilling-ops';
import { RalphGrillingStore, RalphSessionStore } from '@plusplusoneplusplus/coc-native';
import { launchRalphSession } from '../../../src/server/ralph/ralph-launch-service';

describe('native Ralph grilling admission and recovery', () => {
    let dataDir: string;
    let store: ReturnType<typeof createMockProcessStore>;
    let queue: TaskQueueManager;
    let task: CreateTaskInput;
    const sessionId = 'ralph-native-test';
    const workspaceId = 'ws-target';

    beforeEach(async () => {
        dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'native-grilling-'));
        store = createMockProcessStore();
        store.getWorkspaces = vi.fn().mockResolvedValue([{ id: workspaceId, rootPath: dataDir }, { id: 'ws-parent' }]);
        queue = new TaskQueueManager();
        const submission = buildRalphGrillingSubmission({ prompt: 'Build a thing', sessionId, skills: ['impl', 'grill-me'] });
        task = { id: 'interview', type: 'chat', priority: 'normal', payload: { kind: 'chat', workspaceId,
            ...submission, context: { ...submission.context, spawnedFromProcessId: 'queue_parent' } } };
    });

    afterEach(async () => { await fs.rm(dataDir, { recursive: true, force: true }); });

    async function admit() { await prepareRalphGrilling(task, { dataDir, store, enabled: true }); }
    async function process(content: string, extra: Partial<AIProcess> = {}) {
        const proc = createProcessFixture({ id: 'queue_interview', status: 'completed',
            metadata: { workspaceId, mode: 'ask', ralph: { phase: 'grilling', sessionId } },
            conversationTurns: [
                { role: 'user', turnIndex: 0, content: 'Build a thing', timestamp: new Date() },
                { role: 'assistant', turnIndex: 1, content, timestamp: new Date(), streaming: false },
            ], ...extra });
        await store.addProcess(proc);
        return proc;
    }

    it('keeps synthesized goals in the owning workspace managed Plans directory', () => {
        const grilling = new RalphGrillingStore(dataDir);
        const goal = grilling.goalPath(workspaceId, sessionId);
        expect(goal).toBe(path.resolve(getRepoDataPath(dataDir, workspaceId,
            path.join('notes', 'Plans', `${sessionId}.goal.md`))));
        expect(grilling.goalPath('ws-parent', sessionId)).not.toBe(goal);
        expect(() => grilling.goalPath(workspaceId, '../escape')).toThrow('Invalid Ralph session identity');
    });

    it('shares composer skills and native Ask identity, never queues execution', async () => {
        await admit();
        expect(task.payload.mode).toBe('ask');
        expect((task.payload.context as any).skills).toEqual(['impl', 'grill-me']);
        expect(task.payload.prompt).toContain(new RalphGrillingStore(dataDir).goalPath(workspaceId, sessionId).replace(/\\/g, '/'));
        expect(await new RalphSessionStore({ dataDir }).readSessionRecord(workspaceId, sessionId)).toMatchObject({ phase: 'grilling', currentIteration: 0, iterations: [] });
        expect(queue.getQueued()).toEqual([]);
        await admit(); // Canonical preparation can be called again by the route adapter.
        expect(String(task.payload.prompt).match(/Save the final synthesized/g)).toHaveLength(1);
    });

    it.each([false, undefined])('rejects disabled/missing Ralph availability (%s)', async enabled => {
        await expect(prepareRalphGrilling(task, { dataDir, store, enabled: enabled === true })).rejects.toThrow('disabled');
        expect(await new RalphSessionStore({ dataDir }).readSessionRecord(workspaceId, sessionId)).toBeNull();
    });

    it('rejects unknown owners, unsafe session IDs and identity reuse by another child', async () => {
        await admit();
        await expect(prepareRalphGrilling({ ...task, id: 'other-child' }, { dataDir, store, enabled: true })).rejects.toThrow('another conversation');
        (task.payload.context as any).ralph.sessionId = '../../outside';
        await expect(admit()).rejects.toThrow('identity');
        task.payload.workspaceId = 'unknown';
        await expect(admit()).rejects.toThrow('registered');
    });

    it('persists validated synthesis and stable readiness without a SPA, then rejects edited artifacts', async () => {
        await admit();
        const proc = await process('## Goal\nBuild a thing\n\n## Acceptance Criteria\n- Tests pass');
        const state = (await reconcileRalphGoal(proc, { dataDir, store }))!;
        const grilling = new RalphGrillingStore(dataDir);
        expect(await grilling.validatedGoal(state)).toContain('## Goal');
        expect((await store.getProcess(proc.id))?.metadata?.ralphGoal).toEqual(state.goal);
        const restored = await new RalphGrillingStore(dataDir).read(workspaceId, sessionId);
        expect(restored?.goal).toEqual(state.goal);
        await reconcileRalphGoal(proc, { dataDir, store });
        expect((await grilling.read(workspaceId, sessionId))?.goal).toEqual(state.goal);
        await fs.writeFile(state.goal!.path, '## Goal\nChanged without review');
        expect(await grilling.validatedGoal(state)).toBeUndefined();
        expect((await projectRalphGrillingMetadata(proc, dataDir)).metadata?.ralphGoal).toBeNull();
        expect((await reconcileRalphGoal(proc, { dataDir, store }))?.goal).toBeUndefined();
        expect(await fs.readFile(state.goal!.path, 'utf8')).toContain('Changed without review');
    });

    it('pending native questions, cancellation, and a newer interview request cannot be ready', async () => {
        await admit();
        const proc = await process('## Goal\nBuild it', { pendingAskUser: [{ question: 'Choose a scope' }] as any });
        expect((await reconcileRalphGoal(proc, { dataDir, store }))?.goal).toBeUndefined();
        await store.updateProcess(proc.id, { pendingAskUser: undefined });
        expect((await reconcileRalphGoal(proc, { dataDir, store }))?.goal).toBeDefined();
        proc.conversationTurns!.push({ role: 'user', turnIndex: 2, timestamp: new Date(), content: 'Need context' });
        expect((await reconcileRalphGoal(proc, { dataDir, store }))?.goal).toBeUndefined();
        await store.updateProcess(proc.id, { status: 'cancelled' });
        expect((await reconcileRalphGoal(proc, { dataDir, store }))?.goal).toBeUndefined();
        expect(queue.getQueued()).toEqual([]);
    });

    it('launches a target-owned interview through the same queue admission, preserving Auto overrides', async () => {
        const enqueue = vi.fn(async (input: CreateTaskInput) => queue.enqueue(input));
        const result = await launchRalphSession({ goalSpec: 'Build it', entryPoint: 'grill', workspaceId,
            spawnedFromProcessId: 'queue_parent', title: 'Interview',
            aiSelection: { autoProviderRouting: true, config: { effortTier: 'high' } } },
        { bridge: { enqueue } as any, dataDir, store, getRalphEnabled: () => true });
        expect(result).toMatchObject({ ok: true, phase: 'grilling', workspaceId });
        const input = enqueue.mock.calls[0][0];
        expect(input.payload).toMatchObject({ mode: 'ask', customTitle: 'Interview', context: {
            spawnedFromProcessId: 'queue_parent', autoProviderRouting: { requested: true }, skills: ['grill-me'],
        } });
        expect(input.payload.provider).toBeUndefined();
        expect(input.config).toEqual({ effortTier: 'high' });
        expect(queue.getQueued().every(row => row.payload.mode === 'ask')).toBe(true);
    });

    it('reuses a source-approved execution admission across retries and restart without a duplicate child', async () => {
        const requestId = '12345678-1234-4234-9234-123456789abc';
        const input = { goalSpec: '## Goal\nApproved feature', workspaceId, requestId };
        const enqueue = vi.fn(async (input: CreateTaskInput) => queue.enqueue(input));
        const deps = { bridge: { enqueue, getTask: (id: string) => queue.getTask(id) } as any, dataDir, store, getRalphEnabled: () => true };
        const launches = await Promise.all([launchRalphSession(input, deps), launchRalphSession(input, deps)]);
        expect(launches[0]).toEqual(launches[1]); expect(enqueue).toHaveBeenCalledOnce();
        expect(await launchRalphSession(input, deps)).toEqual(launches[0]);
        expect(await launchRalphSession({ ...input, goalSpec: 'Different' }, deps)).toMatchObject({ ok: false });
        expect(enqueue).toHaveBeenCalledOnce();
    });

    it('recovers queue acceptance after an observer fails and rejects uncertain crash replay', async () => {
        const requestId = '12345678-1234-4234-9234-123456789def';
        const input = { goalSpec: 'Build it', entryPoint: 'grill' as const, workspaceId, requestId };
        const enqueue = vi.fn(async (input: CreateTaskInput) => { queue.enqueue(input); throw new Error('observer failed'); });
        const deps = { bridge: { enqueue, getTask: (id: string) => queue.getTask(id) } as any, dataDir, store, getRalphEnabled: () => true };
        const admitted = await launchRalphSession(input, deps);
        expect(admitted).toMatchObject({ ok: true, phase: 'grilling', processId: `queue_${requestId}` });
        expect(await launchRalphSession(input, deps)).toEqual(admitted);
        expect(enqueue).toHaveBeenCalledOnce();
        const uncertainId = '12345678-1234-4234-9234-123456789aaa';
        const sessionDir = new RalphSessionStore({ dataDir }).getSessionDir(workspaceId, `ralph-approved-${uncertainId}`);
        await fs.mkdir(sessionDir, { recursive: true });
        await fs.writeFile(path.join(sessionDir, 'admission.json'), JSON.stringify({ goalSpec: input.goalSpec, entryPoint: 'grill', status: 'admitting' }));
        expect(await launchRalphSession({ ...input, requestId: uncertainId }, deps)).toMatchObject({ ok: false, error: expect.stringContaining('uncertain') });
        expect(enqueue).toHaveBeenCalledOnce();
    });

    it('does not relaunch a rejected delegation whose admission receipt has settled', async () => {
        const input = { goalSpec: 'Build it', entryPoint: 'grill' as const, workspaceId,
            requestId: '12345678-1234-4234-9234-123456789bbb' };
        const enqueue = vi.fn().mockRejectedValue(new Error('Queue rejected'));
        const deps = { bridge: { enqueue, getTask: () => undefined } as any, dataDir, store, getRalphEnabled: () => true };
        const rejected = await launchRalphSession(input, deps);
        expect(rejected).toMatchObject({ ok: false, error: 'Queue rejected' });
        expect(await launchRalphSession(input, deps)).toEqual(rejected);
        expect(enqueue).toHaveBeenCalledOnce();
    });
});
