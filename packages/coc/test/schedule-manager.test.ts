/**
 * Tests for core manager logic.
 */

import { EventEmitter } from 'events';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { NativeRepoScheduleOverrideStore } from '@plusplusoneplusplus/coc-native';
import { ScheduleManager } from '../src/server/schedule/schedule-manager';
import { ScheduleYamlPersistence } from '../src/server/schedule/schedule-yaml-persistence';

// ============================================================================
// Helpers
// ============================================================================

function createTempDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-mgr-test-'));
}

function cleanupDir(dir: string): void {
    try {
        fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* ignore */ }
}

async function waitForQueuedTask(queue: ReturnType<typeof createDeferredQueueManager>): Promise<string> {
    const start = Date.now();
    while (queue.taskIds().length === 0) {
        if (Date.now() - start > 1000) {
            throw new Error('Timed out waiting for queued task');
        }
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    return queue.taskIds()[0];
}

function createDeferredQueueManager() {
    const emitter = new EventEmitter();
    const tasks = new Map<string, any>();
    let nextTask = 0;

    const queue = {
        enqueue: vi.fn((input: any) => {
            const id = input.id ?? `task_${++nextTask}`;
            tasks.set(id, {
                ...input,
                id,
                status: 'queued',
                createdAt: Date.now(),
            });
            return id;
        }),
        getTask: vi.fn((taskId: string) => tasks.get(taskId)),
        on: emitter.on.bind(emitter),
        off: emitter.off.bind(emitter),
        complete(taskId: string) {
            const task = tasks.get(taskId);
            task.status = 'completed';
            task.completedAt = Date.now();
            emitter.emit('taskCompleted', task, { ok: true });
        },
        fail(taskId: string, error: Error) {
            const task = tasks.get(taskId);
            task.status = 'failed';
            task.completedAt = Date.now();
            task.error = error.message;
            emitter.emit('taskFailed', task, error);
        },
        cancel(taskId: string) {
            const task = tasks.get(taskId);
            task.status = 'cancelled';
            emitter.emit('taskCancelled', task);
        },
        ralphComplete(event: Record<string, unknown>) {
            emitter.emit('ralphSessionComplete', {
                type: 'ralphSessionComplete',
                ...event,
            });
        },
        taskIds() {
            return Array.from(tasks.keys());
        },
    };

    return queue;
}

// ============================================================================
// ScheduleManager Tests
// ============================================================================

describe('ScheduleManager', () => {
    let dataDir: string;
    let persistence: ScheduleYamlPersistence;
    let manager: ScheduleManager;

    beforeEach(() => {
        dataDir = createTempDir();
        persistence = new ScheduleYamlPersistence(dataDir);
        manager = new ScheduleManager(persistence);
    });

    afterEach(() => {
        manager.dispose();
        cleanupDir(dataDir);
    });

    const REPO_ID = 'test-repo-id';

    describe('addSchedule', () => {
        it('creates a schedule with generated ID', async () => {
            const schedule = await manager.addSchedule(REPO_ID, {
                name: 'Test',
                target: 'pipelines/test.yaml',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'notify',
                status: 'active',
            });

            expect(schedule.id).toMatch(/^sch_/);
            expect(schedule.name).toBe('Test');
            expect(schedule.createdAt).toBeDefined();
        });

        it('emits schedule-added event', async () => {
            const events: any[] = [];
            manager.on('change', (e: any) => events.push(e));

            await manager.addSchedule(REPO_ID, {
                name: 'Test',
                target: 'test.yaml',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'notify',
                status: 'active',
            });

            expect(events).toHaveLength(1);
            expect(events[0].type).toBe('schedule-added');
            expect(events[0].repoId).toBe(REPO_ID);
        });
    });

    describe('updateSchedule', () => {
        it('updates schedule properties', async () => {
            const schedule = await manager.addSchedule(REPO_ID, {
                name: 'Original',
                target: 'test.yaml',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'notify',
                status: 'active',
            });

            const updated = await manager.updateSchedule(REPO_ID, schedule.id, { name: 'Updated', status: 'paused' });
            expect(updated).toBeDefined();
            expect(updated!.name).toBe('Updated');
            expect(updated!.status).toBe('paused');
        });

        it('emits schedule-updated event', async () => {
            const schedule = await manager.addSchedule(REPO_ID, {
                name: 'Test',
                target: 'test.yaml',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'notify',
                status: 'active',
            });

            const events: any[] = [];
            manager.on('change', (e: any) => events.push(e));

            await manager.updateSchedule(REPO_ID, schedule.id, { status: 'paused' });

            expect(events.some(e => e.type === 'schedule-updated')).toBe(true);
        });
    });

    describe('removeSchedule', () => {
        it('emits schedule-removed event', async () => {
            const schedule = await manager.addSchedule(REPO_ID, {
                name: 'Test',
                target: 'test.yaml',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'notify',
                status: 'active',
            });

            const events: any[] = [];
            manager.on('change', (e: any) => events.push(e));

            await manager.removeSchedule(REPO_ID, schedule.id);
            expect(events.some(e => e.type === 'schedule-removed')).toBe(true);
        });
    });

    describe('triggerRun', () => {
        it('throws for non-existent schedule', async () => {
            await expect(manager.triggerRun(REPO_ID, 'nonexistent')).rejects.toThrow('Schedule not found');
        });

        it('emits schedule-triggered and schedule-run-complete events', async () => {
            const schedule = await manager.addSchedule(REPO_ID, {
                name: 'Event Test',
                target: 'test.yaml',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'notify',
                status: 'active',
            });

            const events: any[] = [];
            manager.on('change', (e: any) => events.push(e));

            await manager.triggerRun(REPO_ID, schedule.id);
            expect(events.some(e => e.type === 'schedule-triggered')).toBe(true);
            expect(events.some(e => e.type === 'schedule-run-complete')).toBe(true);
        });

        it('keeps a queued schedule run active until the queue task completes', async () => {
            const queue = createDeferredQueueManager();
            const mgr = new ScheduleManager(persistence, queue as any);
            const events: any[] = [];
            mgr.on('change', (e: any) => events.push(e));

            const schedule = await mgr.addSchedule(REPO_ID, {
                name: 'Deferred Queue',
                target: 'test.yaml',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'notify',
                status: 'paused',
            });

            const runPromise = mgr.triggerRun(REPO_ID, schedule.id);
            await Promise.resolve();

            const taskId = queue.taskIds()[0];
            expect(taskId).toBeDefined();
            expect(mgr.getRunHistory(REPO_ID, schedule.id)[0].status).toBe('running');
            expect(mgr.isRunning(schedule.id, REPO_ID)).toBe(true);
            expect(events.some(e => e.type === 'schedule-triggered' && e.run?.status === 'running')).toBe(true);
            expect(events.some(e => e.type === 'schedule-run-complete')).toBe(false);

            let settled = false;
            runPromise.then(() => { settled = true; });
            await Promise.resolve();
            expect(settled).toBe(false);

            queue.complete(taskId);

            const run = await runPromise;
            expect(run.status).toBe('completed');
            expect(run.completedAt).toBeDefined();
            expect(mgr.isRunning(schedule.id, REPO_ID)).toBe(false);
            expect(events.some(e => e.type === 'schedule-run-complete' && e.run?.id === run.id)).toBe(true);

            mgr.dispose();
        });

        it('marks the schedule run failed when the queued task fails', async () => {
            const queue = createDeferredQueueManager();
            const mgr = new ScheduleManager(persistence, queue as any);
            const events: any[] = [];
            mgr.on('change', (e: any) => events.push(e));

            const schedule = await mgr.addSchedule(REPO_ID, {
                name: 'Deferred Failure',
                target: 'test.yaml',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'stop',
                status: 'active',
            });

            const runPromise = mgr.triggerRun(REPO_ID, schedule.id);
            await Promise.resolve();
            queue.fail(queue.taskIds()[0], new Error('queued task failed'));

            const run = await runPromise;
            expect(run.status).toBe('failed');
            expect(run.error).toContain('queued task failed');
            expect(mgr.getSchedule(REPO_ID, schedule.id)?.status).toBe('stopped');
            expect(mgr.isRunning(schedule.id, REPO_ID)).toBe(false);
            expect(events.some(e =>
                e.type === 'schedule-run-complete'
                && e.run?.id === run.id
                && e.run?.status === 'failed'
                && String(e.run?.error).includes('queued task failed')
            )).toBe(true);

            mgr.dispose();
        });

        it('stops an activated repo schedule after a failed manual run', async () => {
            const root = path.join(dataDir, 'repo');
            const dir = path.join(root, '.github', 'schedules');
            fs.mkdirSync(dir, { recursive: true });
            const file = path.join(dir, 'failure.yaml');
            const yaml = 'name: Failure\ntarget: exit 3\ntargetType: script\nonFailure: stop\n';
            fs.writeFileSync(file, yaml);
            const overrides = new NativeRepoScheduleOverrideStore(dataDir);
            const queue = createDeferredQueueManager();
            const mgr = new ScheduleManager(persistence, queue as any, overrides);
            try {
                await mgr.registerWorkspacePath(REPO_ID, root);
                await mgr.updateSchedule(REPO_ID, 'repo:failure', { status: 'active' });
                expect(overrides.load(REPO_ID)['repo:failure']?.status).toBe('active');
                const pending = mgr.triggerRun(REPO_ID, 'repo:failure');
                queue.fail(await waitForQueuedTask(queue), new Error('Exit code 3'));
                expect(await pending).toMatchObject({ status: 'failed', error: 'Exit code 3' });
                expect(mgr.getSchedule(REPO_ID, 'repo:failure')?.status).toBe('stopped');
                await vi.waitFor(() => expect(overrides.load(REPO_ID)['repo:failure']?.status).toBe('stopped'));
                expect(fs.readFileSync(file, 'utf8')).toBe(yaml);
            } finally {
                mgr.dispose();
            }
        });

        it('keeps a cancelled run cancelled without stopping the schedule', async () => {
            const queue = createDeferredQueueManager();
            const mgr = new ScheduleManager(persistence, queue as any);
            const schedule = await mgr.addSchedule(REPO_ID, {
                name: 'Cancelled', target: 'echo hi', cron: '0 9 * * *', params: {},
                targetType: 'script', onFailure: 'stop', status: 'active',
            });
            const runPromise = mgr.triggerRun(REPO_ID, schedule.id);
            await waitForQueuedTask(queue);
            queue.cancel(queue.taskIds()[0]);
            expect(await runPromise).toMatchObject({ status: 'cancelled' });
            expect(mgr.getRunHistory(REPO_ID, schedule.id)[0].status).toBe('cancelled');
            expect(mgr.getSchedule(REPO_ID, schedule.id)?.status).toBe('active');
            mgr.dispose();
        });

        it('records a script timeout and stops the schedule', async () => {
            const queue = createDeferredQueueManager();
            const mgr = new ScheduleManager(persistence, queue as any);
            const schedule = await mgr.addSchedule(REPO_ID, {
                name: 'Timed out', target: 'sleep 60', cron: '0 9 * * *', params: {},
                targetType: 'script', onFailure: 'stop', status: 'active',
            });
            const pending = mgr.triggerRun(REPO_ID, schedule.id);
            queue.fail(await waitForQueuedTask(queue), new Error('Timed out after 60 s'));
            expect(await pending).toMatchObject({ status: 'failed', error: 'Timed out after 60 s' });
            expect(mgr.getRunHistory(REPO_ID, schedule.id)[0]).toMatchObject({ status: 'failed', error: 'Timed out after 60 s' });
            expect(mgr.getSchedule(REPO_ID, schedule.id)?.status).toBe('stopped');
            mgr.dispose();
        });

        it('keeps a scheduled Ralph run active until the Ralph session completes', async () => {
            const queue = createDeferredQueueManager();
            const mgr = new ScheduleManager(persistence, queue as any, null, dataDir);
            const events: any[] = [];
            mgr.on('change', (e: any) => events.push(e));

            const schedule = await mgr.addSchedule(REPO_ID, {
                name: 'Scheduled Ralph',
                target: 'goal.md',
                cron: '0 9 * * *',
                params: { flavor: 'regression' },
                onFailure: 'notify',
                status: 'paused',
                mode: 'ralph',
            });

            const runPromise = mgr.triggerRun(REPO_ID, schedule.id);
            await Promise.resolve();

            const taskId = await waitForQueuedTask(queue);
            const task = queue.getTask(taskId);
            const sessionId = task.payload.context.ralph.sessionId;
            const scheduleRunId = task.payload.context.scheduleRunId;

            expect(sessionId).toMatch(/^ralph-/);
            expect(scheduleRunId).toBe(mgr.getRunHistory(REPO_ID, schedule.id)[0].id);
            expect(task.payload.context.scheduleId).toBe(schedule.id);
            expect(task.payload.context.scheduleParams).toEqual({ flavor: 'regression' });

            queue.complete(taskId);
            await Promise.resolve();

            expect(mgr.getRunHistory(REPO_ID, schedule.id)[0].status).toBe('running');
            expect(mgr.isRunning(schedule.id, REPO_ID)).toBe(true);
            expect(events.some(e => e.type === 'schedule-run-complete')).toBe(false);

            queue.ralphComplete({
                workspaceId: REPO_ID,
                sessionId,
                processId: `queue_${taskId}`,
                totalIterations: 3,
                reason: 'signal',
            });

            const run = await runPromise;
            expect(run.status).toBe('completed');
            expect(run.ralphSessionId).toBe(sessionId);
            expect(mgr.isRunning(schedule.id, REPO_ID)).toBe(false);
            expect(events.some(e => e.type === 'schedule-run-complete' && e.run?.id === run.id)).toBe(true);

            mgr.dispose();
        });

        it.each(['final-check-failed', 'iteration-enqueue-failed', 'iteration-failed', 'no-signal'])('fails a scheduled Ralph run for terminal reason %s', async reason => {
            const queue = createDeferredQueueManager();
            const mgr = new ScheduleManager(persistence, queue as any, null, dataDir);
            const events: any[] = [];
            mgr.on('change', (e: any) => events.push(e));

            const schedule = await mgr.addSchedule(REPO_ID, {
                name: 'Scheduled Ralph Failure',
                target: 'goal.md',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'stop',
                status: 'paused',
                mode: 'ralph',
            });

            const runPromise = mgr.triggerRun(REPO_ID, schedule.id);
            await Promise.resolve();

            const taskId = await waitForQueuedTask(queue);
            const sessionId = queue.getTask(taskId).payload.context.ralph.sessionId;
            queue.complete(taskId);
            queue.ralphComplete({
                workspaceId: REPO_ID,
                sessionId,
                processId: `queue_${taskId}`,
                totalIterations: 1,
                reason,
            });

            const run = await runPromise;
            expect(run.status).toBe('failed');
            expect(run.error).toContain(reason);
            expect(mgr.getSchedule(REPO_ID, schedule.id)?.status).toBe('stopped');
            expect(events.some(e =>
                e.type === 'schedule-run-complete'
                && e.run?.id === run.id
                && e.run?.status === 'failed'
                && String(e.run?.error).includes(reason)
            )).toBe(true);

            mgr.dispose();
        });

        it('records enqueue failures immediately', async () => {
            const queue = {
                enqueue: vi.fn(() => {
                    throw new Error('enqueue failed');
                }),
            };
            const mgr = new ScheduleManager(persistence, queue as any);

            const schedule = await mgr.addSchedule(REPO_ID, {
                name: 'Enqueue Failure',
                target: 'test.yaml',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'notify',
                status: 'paused',
            });

            const run = await mgr.triggerRun(REPO_ID, schedule.id);
            expect(run.status).toBe('failed');
            expect(run.error).toContain('enqueue failed');
            expect(run.completedAt).toBeDefined();
            expect(mgr.isRunning(schedule.id, REPO_ID)).toBe(false);

            mgr.dispose();
        });
    });

    describe('timer overlap handling', () => {
        it('records a missed run and waits for the active run to finish before rescheduling', async () => {
            vi.useFakeTimers();
            vi.setSystemTime(new Date('2026-02-18T10:00:30Z'));

            const queue = createDeferredQueueManager();
            const mgr = new ScheduleManager(persistence, queue as any);
            const events: any[] = [];
            mgr.on('change', (e: any) => events.push(e));

            try {
                const schedule = await mgr.addSchedule(REPO_ID, {
                    name: 'Overlap Schedule',
                    target: 'test.yaml',
                    cron: '* * * * *',
                    params: {},
                    onFailure: 'notify',
                    status: 'active',
                });

                const activeRunPromise = mgr.triggerRun(REPO_ID, schedule.id);
                await Promise.resolve();
                const activeTaskId = queue.taskIds()[0];
                expect(queue.enqueue).toHaveBeenCalledTimes(1);

                await vi.advanceTimersByTimeAsync(30_000);

                const historyAfterMiss = mgr.getRunHistory(REPO_ID, schedule.id);
                expect(queue.enqueue).toHaveBeenCalledTimes(1);
                expect(historyAfterMiss[0].status).toBe('missed');
                expect(historyAfterMiss[0].completedAt).toBeDefined();
                expect(historyAfterMiss[1].status).toBe('running');
                expect(events.some(e => e.type === 'schedule-run-complete' && e.run?.status === 'missed')).toBe(true);

                await vi.advanceTimersByTimeAsync(60_000);
                expect(queue.enqueue).toHaveBeenCalledTimes(1);
                expect(mgr.getRunHistory(REPO_ID, schedule.id).filter(run => run.status === 'missed')).toHaveLength(1);

                queue.complete(activeTaskId);
                await activeRunPromise;
                await Promise.resolve();

                await vi.advanceTimersByTimeAsync(59_000);
                expect(queue.enqueue).toHaveBeenCalledTimes(1);

                await vi.advanceTimersByTimeAsync(1_000);
                expect(queue.enqueue).toHaveBeenCalledTimes(2);

                const secondTaskId = queue.taskIds()[1];
                queue.complete(secondTaskId);
                await Promise.resolve();
            } finally {
                mgr.dispose();
                vi.useRealTimers();
            }
        });
    });

    describe('restore', () => {
        it('restores schedules from persistence', async () => {
            // Create a schedule, save, dispose, then restore in a new manager
            await manager.addSchedule(REPO_ID, {
                name: 'Restored Schedule',
                target: 'test.yaml',
                cron: '0 9 * * *',
                params: { env: 'prod' },
                onFailure: 'stop',
                status: 'paused',
            });

            manager.dispose();

            const newManager = new ScheduleManager(persistence);
            await newManager.restore();

            const schedules = newManager.getSchedules(REPO_ID);
            expect(schedules).toHaveLength(1);
            expect(schedules[0].name).toBe('Restored Schedule');
            expect(schedules[0].params).toEqual({ env: 'prod' });
            expect(schedules[0].onFailure).toBe('stop');
            expect(schedules[0].status).toBe('paused');

            newManager.dispose();
        });
    });

    describe('run history limit', () => {
        it('caps run history at 100 entries', async () => {
            const schedule = await manager.addSchedule(REPO_ID, {
                name: 'History Limit',
                target: 'test.yaml',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'notify',
                status: 'active',
            });

            for (let i = 0; i < 105; i++) {
                await manager.triggerRun(REPO_ID, schedule.id);
            }

            const history = manager.getRunHistory(REPO_ID, schedule.id);
            expect(history.length).toBeLessThanOrEqual(100);
        });
    });

    describe('executeRun dispatch by targetType', () => {
        it('enqueues chat task with autopilot mode when targetType is undefined', async () => {
            const enqueued: any[] = [];
            const mockQueue = { enqueue: (task: any) => { enqueued.push(task); return 'tid_1'; } };
            const mgr = new ScheduleManager(persistence, mockQueue as any);

            const schedule = await mgr.addSchedule(REPO_ID, {
                name: 'Prompt Schedule',
                target: 'my-prompt.md',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'notify',
                status: 'active',
            });

            await mgr.triggerRun(REPO_ID, schedule.id);

            expect(enqueued).toHaveLength(1);
            expect(enqueued[0].type).toBe('chat');
            expect(enqueued[0].payload.kind).toBe('chat');
            expect(enqueued[0].payload.mode).toBe('autopilot');
            expect(enqueued[0].payload.context.files).toContain('my-prompt.md');
            expect(enqueued[0].payload.context.scheduleId).toBe(schedule.id);
            expect(enqueued[0].displayName).toBe('[Schedule] Prompt Schedule');

            mgr.dispose();
        });

        it('enqueues run-script task when targetType is script', async () => {
            const enqueued: any[] = [];
            const mockQueue = { enqueue: (task: any) => { enqueued.push(task); return 'tid_3'; } };
            const mgr = new ScheduleManager(persistence, mockQueue as any);

            const schedule = await mgr.addSchedule(REPO_ID, {
                name: 'My Script',
                target: 'echo hello',
                cron: '0 9 * * *',
                params: { workingDirectory: '/tmp/work' },
                onFailure: 'notify',
                status: 'active',
                targetType: 'script',
            });

            await mgr.triggerRun(REPO_ID, schedule.id);

            expect(enqueued).toHaveLength(1);
            expect(enqueued[0].type).toBe('run-script');
            expect(enqueued[0].payload.kind).toBe('run-script');
            expect(enqueued[0].payload.script).toBe('echo hello');
            expect(enqueued[0].payload.workingDirectory).toBe('/tmp/work');
            expect(enqueued[0].payload.scheduleId).toBe(schedule.id);

            mgr.dispose();
        });

        it('forwards schedule.provider onto the enqueued Ralph payload', async () => {
            const enqueued: any[] = [];
            const mockQueue = { enqueue: (task: any) => { enqueued.push(task); return 'tid_ralph_prov'; } };
            const mgr = new ScheduleManager(persistence, mockQueue as any);

            const schedule = await mgr.addSchedule(REPO_ID, {
                name: 'Provider Ralph',
                target: 'goal.md',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'notify',
                status: 'active',
                targetType: 'prompt',
                mode: 'ralph',
                provider: 'codex',
            });

            await mgr.triggerRun(REPO_ID, schedule.id);

            expect(enqueued).toHaveLength(1);
            expect(enqueued[0].payload.mode).toBe('ralph');
            expect(enqueued[0].payload.provider).toBe('codex');

            mgr.dispose();
        });
    });

    describe('model field', () => {
        it('forwards model to config.model when enqueuing chat task', async () => {
            const enqueued: any[] = [];
            const mockQueue = { enqueue: (task: any) => { enqueued.push(task); return 'tid_model'; } };
            const mgr = new ScheduleManager(persistence, mockQueue as any);

            const schedule = await mgr.addSchedule(REPO_ID, {
                name: 'Model Forwarded',
                target: 'my-task.md',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'notify',
                status: 'active',
                model: 'claude-opus-4.6',
            });

            await mgr.triggerRun(REPO_ID, schedule.id);

            expect(enqueued).toHaveLength(1);
            expect(enqueued[0].config.model).toBe('claude-opus-4.6');

            mgr.dispose();
        });
    });

    describe('mode field', () => {
        it('can be updated via updateSchedule', async () => {
            const schedule = await manager.addSchedule(REPO_ID, {
                name: 'Update Mode',
                target: 'prompt.md',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'notify',
                status: 'paused',
            });

            const updated = await manager.updateSchedule(REPO_ID, schedule.id, { mode: 'plan' });
            expect(updated!.mode).toBe('ask');
        });

        it('forwards legacy plan mode as ask payload.mode', async () => {
            const enqueued: any[] = [];
            const mockQueue = { enqueue: (task: any) => { enqueued.push(task); return 'tid_mode_plan'; } };
            const mgr = new ScheduleManager(persistence, mockQueue as any);

            const schedule = await mgr.addSchedule(REPO_ID, {
                name: 'Legacy Plan Mode Schedule',
                target: 'my-task.md',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'notify',
                status: 'active',
                mode: 'plan',
            });

            await mgr.triggerRun(REPO_ID, schedule.id);

            expect(enqueued[0].payload.mode).toBe('ask');

            mgr.dispose();
        });
    });

    describe('taskId field on run records', () => {
        it('sets taskId on run record when enqueuing a prompt schedule', async () => {
            const mockQueue = { enqueue: (_task: any) => 'my_task_id_abc' };
            const mgr = new ScheduleManager(persistence, mockQueue as any);

            const schedule = await mgr.addSchedule(REPO_ID, {
                name: 'Task ID Test',
                target: 'prompt.md',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'notify',
                status: 'active',
            });

            const run = await mgr.triggerRun(REPO_ID, schedule.id);
            expect(run.taskId).toBe('my_task_id_abc');
            expect(run.processId).toBe('queue_my_task_id_abc');

            mgr.dispose();
        });

        it('sets taskId on run record when enqueuing a script schedule', async () => {
            const mockQueue = { enqueue: (_task: any) => 'script_task_xyz' };
            const mgr = new ScheduleManager(persistence, mockQueue as any);

            const schedule = await mgr.addSchedule(REPO_ID, {
                name: 'Script Task ID Test',
                target: 'echo hello',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'notify',
                status: 'active',
                targetType: 'script',
            });

            const run = await mgr.triggerRun(REPO_ID, schedule.id);
            expect(run.taskId).toBe('script_task_xyz');
            expect(run.processId).toBe('queue_script_task_xyz');

            mgr.dispose();
        });

        it('taskId is undefined when queueManager is absent', async () => {
            const mgr = new ScheduleManager(persistence, null);

            const schedule = await mgr.addSchedule(REPO_ID, {
                name: 'No Queue',
                target: 'prompt.md',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'notify',
                status: 'active',
            });

            const run = await mgr.triggerRun(REPO_ID, schedule.id);
            expect(run.taskId).toBeUndefined();
            expect(run.processId).toBeUndefined();

            mgr.dispose();
        });
    });

    describe('restoreRunHistory', () => {
        it('restores run history from persistence on startup', async () => {
            const { NativeDatabase: Database } = await import('@plusplusoneplusplus/coc-native');
            const { initializeDatabase } = await import('@plusplusoneplusplus/forge');
            const { NativeScheduleRunStore: SqliteScheduleRunPersistence } = await import('@plusplusoneplusplus/coc-native');
            const db = new Database(':memory:');
            initializeDatabase(db);
            const runPersistence = new SqliteScheduleRunPersistence(db);

            const schedule = await manager.addSchedule(REPO_ID, {
                name: 'History Restore',
                target: 'prompt.md',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'notify',
                status: 'paused',
            });

            // Trigger a run to populate history, then persist
            manager.restoreRunHistory(runPersistence);
            await manager.triggerRun(REPO_ID, schedule.id);
            manager.dispose();

            // New manager restores history
            const newManager = new ScheduleManager(persistence);
            await newManager.restore();
            newManager.restoreRunHistory(runPersistence);

            const history = newManager.getRunHistory(REPO_ID, schedule.id);
            expect(history.length).toBeGreaterThan(0);
            expect(history[0].scheduleId).toBe(schedule.id);

            newManager.dispose();
            db.close();
        });

        it('does not persist run history when no runPersistence is wired', async () => {
            const { NativeDatabase: Database } = await import('@plusplusoneplusplus/coc-native');
            const { initializeDatabase } = await import('@plusplusoneplusplus/forge');
            const { NativeScheduleRunStore: SqliteScheduleRunPersistence } = await import('@plusplusoneplusplus/coc-native');
            const db = new Database(':memory:');
            initializeDatabase(db);
            const runPersistence = new SqliteScheduleRunPersistence(db);

            const schedule = await manager.addSchedule(REPO_ID, {
                name: 'No Persist',
                target: 'prompt.md',
                cron: '0 9 * * *',
                params: {},
                onFailure: 'notify',
                status: 'paused',
            });

            // Trigger run WITHOUT calling restoreRunHistory (so no persistence is wired)
            await manager.triggerRun(REPO_ID, schedule.id);
            manager.dispose();

            // New manager restores but gets no history since nothing was persisted
            const newManager = new ScheduleManager(persistence);
            await newManager.restore();
            newManager.restoreRunHistory(runPersistence);

            const history = newManager.getRunHistory(REPO_ID, schedule.id);
            expect(history).toHaveLength(0);

            newManager.dispose();
            db.close();
        });
    });
});
