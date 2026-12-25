/** Schedules that coc-server starts: what this process tells it and does for it. */
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RalphSessionStore } from '@plusplusoneplusplus/coc-native';
import { FrontSchedules } from '../../../src/server/schedule/front-schedules';

describe('schedules started by coc-server', () => {
    let dataDir: string;
    beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'front-schedules-')); });
    afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    function setUp(configured = true) {
        const call = vi.fn(async (_store: string, _op: string, _body: object, _timeout?: number): Promise<unknown> => null);
        const queue = Object.assign(new EventEmitter(), { enqueue: vi.fn((task: { id?: string }) => task.id ?? 'made') });
        const schedules = new FrontSchedules(queue as never, dataDir, { call, configured } as never);
        const broadcastProcessEvent = vi.fn();
        const { events, queries } = schedules.front(() => ({ broadcastProcessEvent }));
        return { call, queue, schedules, broadcastProcessEvent, events: events!, queries: queries! };
    }

    it('says when the repos changed, when a Ralph session ended and when to stop', async () => {
        const { call, queue, schedules } = setUp();
        await schedules.reposChanged();
        expect(call).toHaveBeenLastCalledWith('schedule_runs', 'repos', {});
        queue.emit('ralphSessionComplete', { workspaceId: 'ws', sessionId: 'ralph-1', reason: 'complete' });
        expect(call).toHaveBeenLastCalledWith('schedule_runs', 'ralph_ended', { sessionId: 'ralph-1', reason: 'complete' });
        schedules.dispose();
        expect(call).toHaveBeenLastCalledWith('schedule_runs', 'stop', {});
        expect(queue.listenerCount('ralphSessionComplete')).toBe(0);
    });

    it('goes on when coc-server does not take a message', async () => {
        const { call, schedules } = setUp();
        call.mockRejectedValueOnce(new Error('gone'));
        await expect(schedules.reposChanged()).resolves.toBeUndefined();
    });

    it('says nothing without coc-server', async () => {
        const { call, schedules } = setUp(false);
        await schedules.open();
        await schedules.reposChanged();
        schedules.dispose();
        expect(call).not.toHaveBeenCalled();
    });

    it('passes on a fire and its answer', async () => {
        const { call, schedules } = setUp();
        const request = { path: '/api/x/fire', authorization: 'Bearer t', body: '{"text":"hi"}' };
        call.mockResolvedValueOnce({ status: 202, body: '{"status":"queued"}' });
        expect(await schedules.fire(request)).toEqual({ status: 202, body: '{"status":"queued"}' });
        expect(call).toHaveBeenLastCalledWith('schedule_runs', 'fire', request, 120_000);
        call.mockRejectedValueOnce(new Error('gone'));
        await expect(schedules.fire(request)).rejects.toThrow('gone');
    });

    it('tells the open pages about each change', async () => {
        const { broadcastProcessEvent, events } = setUp();
        await events['schedule-run'].handle({ run: '{"id":"run_1","repoId":"a"}' });
        await events['schedule-changed'].handle({ workspaceId: 'b' });
        await events['repo-event-status'].handle({ workspaceId: 'c' });
        expect(broadcastProcessEvent.mock.calls).toEqual(['a', 'b', 'c'].map(repoId => [{ type: 'schedules-changed', repoId }]));
    });

    it('queues tasks', async () => {
        const { queue, queries } = setUp();
        expect(await queries['schedule-task']({ task: '{"id":"t-1","type":"chat"}' })).toEqual({ id: 't-1' });
        expect(queue.enqueue).toHaveBeenLastCalledWith({ id: 't-1', type: 'chat' });
        queue.enqueue.mockImplementationOnce(() => { throw new Error('the queue is full'); });
        expect(await queries['schedule-task']({ task: '{}' })).toEqual({ error: 'the queue is full' });
        expect(await queries['schedule-task']({})).toBeUndefined();
    });

    it('starts a Ralph session with its schedule in the first task', async () => {
        const { queue, queries } = setUp();
        const schedule = JSON.stringify({ id: 'sch_abc', name: 'Nightly', params: { flavor: 'gap-loop' } });
        const asked = { workspaceId: 'ws', schedule, runId: 'run_1', sessionId: 'ralph-1', goal: 'do the thing', model: 'claude-opus-5' };
        expect(await queries['schedule-ralph'](asked)).toEqual({ id: 'made' });
        const session = await new RalphSessionStore({ dataDir }).readSessionRecord('ws', 'ralph-1');
        expect(session).toMatchObject({ originalGoal: 'do the thing', phase: 'executing' });
        expect(queue.enqueue).toHaveBeenLastCalledWith(expect.objectContaining({
            displayName: '[Schedule:Ralph] Nightly', config: { model: 'claude-opus-5' }, repoId: 'ws',
            payload: expect.objectContaining({
                context: expect.objectContaining({
                    scheduleId: 'sch_abc', scheduleRunId: 'run_1', scheduleParams: { flavor: 'gap-loop' },
                    ralph: expect.objectContaining({
                        sessionId: 'ralph-1', originalGoal: 'do the thing', phase: 'executing', maxIterations: session!.maxIterations,
                    }),
                }),
            }),
        }));
        await queries['schedule-ralph']({ ...asked, sessionId: 'ralph-2', model: null });
        expect(queue.enqueue).toHaveBeenLastCalledWith(expect.objectContaining({ config: { model: undefined } }));
        expect(await queries['schedule-ralph']({ ...asked, goal: undefined })).toBeUndefined();
    });
});
