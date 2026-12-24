/** Schedules that coc-server starts: what this process tells it and does for it. */
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeDatabase, NativeScheduleRunStore } from '@plusplusoneplusplus/coc-native';
import { initializeDatabase } from '@plusplusoneplusplus/forge';
import { serverTimeZone } from '../../../src/server/rpc/server-service';
import { FrontScheduleManager, scheduleRunsFrontRegistration } from '../../../src/server/schedule/front-schedules';
import { ScheduleManager } from '../../../src/server/schedule/schedule-manager';
import type { ScheduleRunRecord } from '../../../src/server/schedule/schedule-manager-types';
import { ScheduleYamlPersistence } from '../../../src/server/schedule/schedule-yaml-persistence';

const RUN: ScheduleRunRecord = { id: 'run_1', scheduleId: '', repoId: 'ws', startedAt: '2026-01-01T00:00:00.000Z', status: 'running', trigger: 'api' };

describe('schedules started by coc-server', () => {
    let dataDir: string;
    let db: NativeDatabase;
    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'front-schedules-'));
        db = new NativeDatabase(':memory:');
        initializeDatabase(db);
    });
    afterEach(() => {
        db.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    async function setUp() {
        const call = vi.fn(async (_store: string, _op: string, _body: object): Promise<unknown> => null);
        const queue = Object.assign(new EventEmitter(), { enqueue: vi.fn((task: { id?: string }) => task.id ?? 'made') });
        const manager = new FrontScheduleManager([new ScheduleYamlPersistence(dataDir), queue as never, null, dataDir], dataDir, { call } as never);
        const heard: string[] = [];
        manager.on('change', event => heard.push(`${event.type} ${event.run?.status ?? ''}`.trim()));
        const { id } = await manager.addSchedule('ws', { name: 'Daily', target: 'do it', cron: '* * * * *', params: {}, onFailure: 'notify', status: 'active' });
        const { events, queries } = scheduleRunsFrontRegistration({ scheduleManager: manager });
        const told = (type: string, over: Partial<ScheduleRunRecord>) => events!['schedule-run'].handle({ type, run: JSON.stringify({ ...RUN, scheduleId: id, ...over }) });
        const fires = () => call.mock.calls.filter(([, op]) => op === 'fire').map(([, , body]) => body as { name?: string; fire: object });
        return { call, queue, manager, heard, id, told, events: events!, queries: queries!, fires };
    }

    it('names each change and starts nothing itself', async () => {
        const { call, manager, id, queue } = await setUp();
        const changed = ['schedule_runs', 'changed', { workspaceId: 'ws', rootPath: undefined, timeZone: serverTimeZone() }];
        expect(call.mock.calls).toEqual([changed]);
        await manager.updateSchedule('ws', id, { cron: '0 3 * * *' });
        await manager.removeSchedule('ws', id);
        expect(call.mock.calls).toEqual([changed, changed, changed]);
        await manager.registerWorkspacePath('ws', dataDir);
        expect(call).toHaveBeenLastCalledWith('schedule_runs', 'changed', { workspaceId: 'ws', rootPath: dataDir, timeZone: serverTimeZone() });
        manager.dispose();
        expect(call).toHaveBeenLastCalledWith('schedule_runs', 'stop', {});
        expect(queue.enqueue).not.toHaveBeenCalled();
        expect(queue.listenerCount('ralphSessionComplete')).toBe(0);
    });

    it('names the stored schedules at the start', async () => {
        await setUp();
        const { call, manager } = await setUp();
        call.mockClear();
        await manager.restore();
        expect(call.mock.calls.map(([, op]) => op)).toEqual(['changed']);
    });

    it('shows each run and writes no row', async () => {
        const { manager, heard, id, told } = await setUp();
        const runs = new NativeScheduleRunStore<ScheduleRunRecord>(db);
        manager.restoreRunHistory(runs);
        await told('schedule-triggered', {});
        expect([manager.isRunning(id, 'ws'), manager.isRunning(id, 'other'), manager.isAnyRepoRunning(id)]).toEqual([true, false, true]);
        await told('schedule-run-queued', { taskId: 't', processId: 'queue_t' });
        expect(manager.getRunHistory('ws', id)).toMatchObject([{ id: 'run_1', status: 'running', processId: 'queue_t' }]);
        await told('schedule-run-complete', { id: 'run_2', status: 'missed' });
        await told('schedule-run-complete', { status: 'completed', taskId: 't' });
        expect(manager.getRunHistory('ws', id).map(run => [run.id, run.status])).toEqual([['run_2', 'missed'], ['run_1', 'completed']]);
        expect(manager.isAnyRepoRunning(id)).toBe(false);
        expect(heard).toEqual(['schedule-added', 'schedule-triggered running', 'schedule-run-complete missed', 'schedule-run-complete completed']);
        expect(runs.loadAll()).toEqual([]);
    });

    it('answers a run by hand when it has ended', async () => {
        const { call, manager, id, told, events, fires } = await setUp();
        call.mockResolvedValueOnce({ run: { ...RUN, scheduleId: id } });
        let ended: ScheduleRunRecord | undefined;
        const run = manager.triggerRun('ws', id, 'now').then(value => { ended = value; });
        await told('schedule-triggered', {});
        await vi.waitFor(() => expect(fires()).toHaveLength(1));
        const [{ name, fire }] = fires();
        expect(fire).toEqual({ trigger: 'manual', text: 'now' });
        await told('schedule-run-complete', { status: 'failed', error: 'no luck' });
        expect(ended).toBeUndefined();
        await events['schedule-settled'].handle({ name: name! });
        await run;
        expect(ended).toMatchObject({ status: 'failed', error: 'no luck' });
        call.mockResolvedValueOnce({ refused: { code: 'not-found', message: 'Schedule not found' } });
        await expect(manager.triggerRun('ws', 'gone')).rejects.toThrow('Schedule not found');
    });

    it('passes on fires, refusals and their end', async () => {
        const { call, manager, id, events, fires } = await setUp();
        call.mockResolvedValueOnce({ position: 2 });
        expect(await manager.fire('ws', id, 'hi')).toEqual({ status: 'queued', position: 2 });
        expect(fires()[0]).toMatchObject({ fire: { trigger: 'api', text: 'hi' }, name: undefined });
        const over = vi.fn();
        call.mockResolvedValueOnce({ position: 1 });
        await manager.fireEvent('ws', id, { trigger: 'event', onSettled: over });
        expect(over).not.toHaveBeenCalled();
        await events['schedule-settled'].handle({ name: fires()[1].name! });
        expect(over).toHaveBeenCalledTimes(1);
        call.mockResolvedValueOnce({ refused: { code: 'rate-limited', message: 'later' } });
        await expect(manager.fire('ws', id)).rejects.toMatchObject({ code: 'rate-limited', message: 'later' });
        // A fire nobody will report on any more is over too.
        call.mockRejectedValueOnce(new Error('gone'));
        await expect(manager.fireEvent('ws', id, { trigger: 'event', onSettled: over })).rejects.toThrow('gone');
        call.mockResolvedValueOnce({ position: 1 });
        await manager.fireEvent('ws', id, { trigger: 'event', onSettled: over });
        manager.dispose();
        expect(over).toHaveBeenCalledTimes(3);
    });

    it('queues tasks and Ralph sessions for coc-server', async () => {
        const { call, queue, manager, id, queries } = await setUp();
        expect(await queries['schedule-task']({ task: '{"id":"t-1","type":"chat"}' })).toEqual({ id: 't-1' });
        expect(queue.enqueue).toHaveBeenLastCalledWith({ id: 't-1', type: 'chat' });
        queue.enqueue.mockImplementationOnce(() => { throw new Error('the queue is full'); });
        expect(await queries['schedule-task']({ task: '{}' })).toEqual({ error: 'the queue is full' });
        expect(await queries['schedule-task']({})).toBeUndefined();

        const schedule = JSON.stringify(manager.getSchedule('ws', id));
        expect(await queries['schedule-ralph']({ workspaceId: 'ws', schedule, runId: 'run_1', sessionId: 'ralph-1', goal: 'win', model: null })).toEqual({ id: 'made' });
        expect(queue.enqueue).toHaveBeenLastCalledWith(expect.objectContaining({
            displayName: '[Schedule:Ralph] Daily', config: { model: undefined },
            payload: expect.objectContaining({ context: expect.objectContaining({ scheduleId: id, scheduleRunId: 'run_1', ralph: expect.objectContaining({ sessionId: 'ralph-1' }) }) }),
        }));
        queue.emit('ralphSessionComplete', { workspaceId: 'ws', sessionId: 'ralph-1', reason: 'complete' });
        expect(call).toHaveBeenLastCalledWith('schedule_runs', 'ralph_ended', { sessionId: 'ralph-1', reason: 'complete' });
    });

    it('shows how watching the repos goes', async () => {
        const { manager, events } = await setUp();
        expect(manager.repoEventStatus('ws')).toEqual({ state: 'idle' });
        await events['repo-event-status'].handle({ workspaceId: 'ws', status: '{"state":"ok","repo":"o/r"}' });
        expect(manager.repoEventStatus('ws')).toEqual({ state: 'ok', repo: 'o/r' });
    });

    it('answers nothing while this process starts the schedules', async () => {
        const { events } = scheduleRunsFrontRegistration({ scheduleManager: new ScheduleManager(new ScheduleYamlPersistence(dataDir)) });
        expect(() => events!['schedule-settled'].handle({ name: 'x' })).toThrow('coc-server does not start the schedules');
    });
});
