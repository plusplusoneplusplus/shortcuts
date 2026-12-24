import { describe, expect, it, vi } from 'vitest';
import { ralphFrontRegistration } from '../../../src/server/ralph/front-ralph';
import type { QueueLink } from '../../../src/server/queue/queue-link';
import { createRalphInputOps } from '../../../src/server/routes/ralph-input-ops';

describe('what coc-server asks for a Ralph session', () => {
    const steps: string[] = [];
    const ralphSessions = {
        enqueueTask: vi.fn(async () => { steps.push('queued'); return 'task-1'; }),
        publishChanged: vi.fn(),
        publishEnded: vi.fn(),
        publishAwaitingInput: vi.fn(),
        executionAdmitted: vi.fn(async () => undefined),
        capabilities: () => ({ grilling: true, version: 1, approvedStart: true }),
    };
    const manager = { enqueue: vi.fn(() => { steps.push('queued'); return 'task-2'; }) };
    const queueLink = {
        stored: async () => { steps.push('stored'); },
        managerOf: (id: number) => id === 7 ? manager : undefined,
    } as unknown as QueueLink;
    const queueConfig = { getRalphFinalCheckPolicy: () => ({ maxGapFixLoops: 4 }) };
    const front = () => ralphFrontRegistration({ ralphSessions, queueConfig, queueLink });

    it('answers a queued task once it is stored', async () => {
        const task = { type: 'chat', payload: { kind: 'chat' } };
        expect(await front().queries!['ralph-enqueue']({ task: JSON.stringify(task) })).toEqual({ id: 'task-1' });
        expect(ralphSessions.enqueueTask).toHaveBeenCalledWith(task);
        expect(steps).toEqual(['queued', 'stored']);
        expect(await front().queries!['ralph-enqueue']({ task })).toBeUndefined();
        ralphSessions.enqueueTask.mockRejectedValueOnce(new Error('no provider'));
        expect(await front().queries!['ralph-enqueue']({ task: '{}' })).toEqual({ refused: 'no provider' });
    });

    it('puts what follows a task in the queue of that task', async () => {
        steps.length = 0;
        expect(await front().queries!['ralph-enqueue']({ task: '{"type":"chat"}', queue: 7 })).toEqual({ id: 'task-2' });
        expect(manager.enqueue).toHaveBeenCalledWith({ type: 'chat' });
        expect(steps).toEqual(['queued', 'stored']);
        expect(await front().queries!['ralph-enqueue']({ task: '{}', queue: 8 })).toBeUndefined();
        expect(await front().queries!['ralph-policy']({})).toEqual({ maxGapFixLoops: 4 });
    });

    it('passes on that a session asks', async () => {
        const asking = { workspaceId: 'ws', sessionId: 'a', processId: 'p', iteration: 2 };
        expect(await front().queries!['ralph-awaiting-input'](asking)).toBe(true);
        expect(ralphSessions.publishAwaitingInput).toHaveBeenCalledWith(asking);
        expect(await front().queries!['ralph-awaiting-input']({ ...asking, iteration: '2' })).toBeUndefined();
    });

    it('tells the pages of a session that changed', async () => {
        await front().events!['ralph-session-changed'].handle({ workspaceId: 'ws', sessionId: 'a' });
        expect(ralphSessions.publishChanged).toHaveBeenCalledWith({ workspaceId: 'ws', sessionId: 'a' });
    });

    it('says whether Ralph is on, and passes on where an approved goal runs', async () => {
        expect(await front().queries!['ralph-capabilities']({})).toEqual({ grilling: true, version: 1, approvedStart: true });
        expect(await front().queries!['ralph-admitted']({ workspaceId: 'ws', processId: 'p' })).toBe(true);
        expect(ralphSessions.executionAdmitted).toHaveBeenCalledWith('ws', 'p');
        expect(await front().queries!['ralph-admitted']({ workspaceId: 'ws' })).toBeUndefined();
    });

    it('passes on that a session ended', async () => {
        const ended = { workspaceId: 'ws', sessionId: 'a', processId: '', totalIterations: 2, reason: 'user-stopped' };
        expect(await front().queries!['ralph-ended'](ended)).toBe(true);
        expect(ralphSessions.publishEnded).toHaveBeenCalledWith(ended);
        expect(await front().queries!['ralph-ended']({ ...ended, totalIterations: '2' })).toBeUndefined();

        const publishRalphSessionComplete = vi.fn();
        const broadcastProcessEvent = vi.fn();
        createRalphInputOps({ dataDir: '', store: {}, bridge: { publishRalphSessionComplete }, getWsServer: () => ({ broadcastProcessEvent }) } as never).publishEnded(ended);
        expect(publishRalphSessionComplete).toHaveBeenCalledWith({ type: 'ralphSessionComplete', ...ended });
        expect(broadcastProcessEvent).toHaveBeenCalledWith({ type: 'ralph-session-complete', ...ended });
    });
});
