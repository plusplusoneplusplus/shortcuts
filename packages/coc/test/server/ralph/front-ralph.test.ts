import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RalphSessionStore, registerRalphSessionChangeListener, unregisterRalphSessionChangeListener } from '@plusplusoneplusplus/coc-native';
import { ralphFrontRegistration } from '../../../src/server/ralph/front-ralph';
import type { QueueLink } from '../../../src/server/queue/queue-link';
import { createRalphInputOps } from '../../../src/server/routes/ralph-input-ops';

describe('what coc-server asks for a Ralph session', () => {
    let dataDir: string;
    const steps: string[] = [];
    const ralphSessions = {
        enqueueTask: vi.fn(async () => { steps.push('queued'); return 'task-1'; }),
        publishStopped: vi.fn(),
        executionAdmitted: vi.fn(async () => undefined),
        capabilities: () => ({ grilling: true, version: 1, approvedStart: true }),
    };
    const queueLink = { stored: async () => { steps.push('stored'); } } as unknown as QueueLink;
    const front = () => ralphFrontRegistration({ dataDir, ralphSessions, queueLink });

    beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'front-ralph-')); });
    afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

    it('answers a queued task once it is stored', async () => {
        const task = { type: 'chat', payload: { kind: 'chat' } };
        expect(await front().queries!['ralph-enqueue']({ task: JSON.stringify(task) })).toEqual({ id: 'task-1' });
        expect(ralphSessions.enqueueTask).toHaveBeenCalledWith(task);
        expect(steps).toEqual(['queued', 'stored']);
        expect(await front().queries!['ralph-enqueue']({ task })).toBeUndefined();
        ralphSessions.enqueueTask.mockRejectedValueOnce(new Error('no provider'));
        expect(await front().queries!['ralph-enqueue']({ task: '{}' })).toEqual({ refused: 'no provider' });
    });

    it('tells the listener of a session that changed, and of none that is gone', async () => {
        const heard = vi.fn();
        await new RalphSessionStore({ dataDir }).initSession('ws', 'a', { originalGoal: 'g', maxIterations: 3 });
        registerRalphSessionChangeListener(dataDir, heard);
        try {
            const { handle } = front().events!['ralph-session-changed'];
            await handle({ workspaceId: 'ws', sessionId: 'a' });
            await handle({ workspaceId: 'ws', sessionId: 'gone' });
        } finally {
            unregisterRalphSessionChangeListener(dataDir);
        }
        expect(heard.mock.calls.map(([record]) => record.sessionId)).toEqual(['a']);
    });

    it('says whether Ralph is on, and passes on where an approved goal runs', async () => {
        expect(await front().queries!['ralph-capabilities']({})).toEqual({ grilling: true, version: 1, approvedStart: true });
        expect(await front().queries!['ralph-admitted']({ workspaceId: 'ws', processId: 'p' })).toBe(true);
        expect(ralphSessions.executionAdmitted).toHaveBeenCalledWith('ws', 'p');
        expect(await front().queries!['ralph-admitted']({ workspaceId: 'ws' })).toBeUndefined();
    });

    it('passes on that the user stopped a session', async () => {
        const stopped = { workspaceId: 'ws', sessionId: 'a', processId: '', totalIterations: 2 };
        expect(await front().queries!['ralph-stopped'](stopped)).toBe(true);
        expect(ralphSessions.publishStopped).toHaveBeenCalledWith(stopped);
        expect(await front().queries!['ralph-stopped']({ ...stopped, totalIterations: '2' })).toBeUndefined();

        const publishRalphSessionComplete = vi.fn();
        const broadcastProcessEvent = vi.fn();
        createRalphInputOps({ dataDir, store: {}, bridge: { publishRalphSessionComplete }, getWsServer: () => ({ broadcastProcessEvent }) } as never).publishStopped(stopped);
        expect(publishRalphSessionComplete).toHaveBeenCalledWith({ type: 'ralphSessionComplete', ...stopped, reason: 'user-stopped' });
        expect(broadcastProcessEvent).toHaveBeenCalledWith({ type: 'ralph-session-complete', ...stopped, reason: 'user-stopped' });
    });
});
