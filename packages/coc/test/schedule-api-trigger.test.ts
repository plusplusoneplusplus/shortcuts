/**
 * ScheduleManager triggers beyond cron: schedules with no cron, the API
 * trigger's token lifecycle, fires (start, queue, drain, refusals), the
 * payload handed to the agent, and the trigger recorded on each run.
 */

import { EventEmitter } from 'events';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ScheduleManager, ScheduleFireError } from '../src/server/schedule/schedule-manager';
import { ScheduleYamlPersistence } from '../src/server/schedule/schedule-yaml-persistence';
import { RepoScheduleOverrideStore } from '../src/server/schedule/repo-schedule-overrides';
import { MAX_PENDING_FIRES, hashApiToken } from '../src/server/schedule/schedule-fire';

const REPO_ID = 'repo-api';

function createQueue() {
    const emitter = new EventEmitter();
    const tasks = new Map<string, any>();
    let next = 0;
    return {
        enqueue: vi.fn((input: any) => {
            const id = `task_${++next}`;
            tasks.set(id, { ...input, id, status: 'queued', createdAt: Date.now() });
            return id;
        }),
        getTask: vi.fn((id: string) => tasks.get(id)),
        on: emitter.on.bind(emitter),
        off: emitter.off.bind(emitter),
        complete(id: string) {
            const task = tasks.get(id);
            task.status = 'completed';
            task.completedAt = Date.now();
            emitter.emit('taskCompleted', task, { ok: true });
        },
        ids: () => Array.from(tasks.keys()),
        prompt: (id: string) => tasks.get(id).payload.prompt as string,
    };
}

async function until(check: () => boolean): Promise<void> {
    const start = Date.now();
    while (!check()) {
        if (Date.now() - start > 1000) throw new Error('Timed out');
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

describe('ScheduleManager API trigger', () => {
    let dataDir: string;
    let queue: ReturnType<typeof createQueue>;
    let manager: ScheduleManager;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-api-test-'));
        queue = createQueue();
        manager = new ScheduleManager(new ScheduleYamlPersistence(dataDir), queue as any);
    });

    afterEach(() => {
        manager.dispose();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    function addSchedule(overrides: Record<string, unknown> = {}) {
        return manager.addSchedule(REPO_ID, {
            name: 'Investigate alert',
            target: 'alerts.md',
            params: {},
            onFailure: 'notify',
            status: 'active',
            ...overrides,
        });
    }

    it('keeps a schedule with no cron and never times a run for it', async () => {
        const schedule = await addSchedule();
        expect(schedule.cron).toBeUndefined();
        expect(queue.enqueue).not.toHaveBeenCalled();

        const updated = await manager.updateSchedule(REPO_ID, schedule.id, { cron: '0 9 * * *' });
        expect(updated?.cron).toBe('0 9 * * *');
        const cleared = await manager.updateSchedule(REPO_ID, schedule.id, { cron: null });
        expect(cleared && 'cron' in cleared).toBe(false);
    });

    it('rejects an invalid cron', async () => {
        await expect(addSchedule({ cron: 'nope' })).rejects.toThrow();
    });

    it('creates a token, persists only its hash, and survives a restart', async () => {
        const schedule = await addSchedule();
        const token = await manager.createApiToken(REPO_ID, schedule.id);

        const stored = manager.getSchedule(REPO_ID, schedule.id)!;
        expect(stored.api?.tokenHash).toBe(hashApiToken(token));
        const onDisk = fs.readdirSync(path.join(dataDir, 'repos', REPO_ID, 'schedules'))
            .map(f => fs.readFileSync(path.join(dataDir, 'repos', REPO_ID, 'schedules', f), 'utf-8'))
            .join('\n');
        expect(onDisk).toContain(hashApiToken(token));
        expect(onDisk).not.toContain(token);

        const restarted = new ScheduleManager(new ScheduleYamlPersistence(dataDir));
        await restarted.restore();
        expect(restarted.getSchedule(REPO_ID, schedule.id)?.api?.tokenHash).toBe(hashApiToken(token));
        restarted.dispose();
    });

    it('rotates and deletes the token', async () => {
        const schedule = await addSchedule();
        const first = await manager.createApiToken(REPO_ID, schedule.id);
        const second = await manager.createApiToken(REPO_ID, schedule.id);
        expect(second).not.toBe(first);
        expect(manager.getSchedule(REPO_ID, schedule.id)?.api?.tokenHash).toBe(hashApiToken(second));

        await manager.deleteApiToken(REPO_ID, schedule.id);
        expect(manager.getSchedule(REPO_ID, schedule.id)?.api).toBeUndefined();
        await expect(manager.fire(REPO_ID, schedule.id)).rejects.toMatchObject({ code: 'not-found' });
    });

    it('starts a run tagged api, with the text as an untrusted payload', async () => {
        const schedule = await addSchedule();
        await manager.createApiToken(REPO_ID, schedule.id);

        const result = await manager.fire(REPO_ID, schedule.id, 'Error rate 2.3% after deploy 4821\nstack...');
        expect(result.status).toBe('started');
        const run = result.status === 'started' ? result.run : undefined;
        expect(run).toMatchObject({ trigger: 'api', summary: 'Error rate 2.3% after deploy 4821', status: 'running' });
        expect(run?.processId).toBeDefined();

        const prompt = queue.prompt(queue.ids()[0]);
        expect(prompt).toContain('Follow the instruction alerts.md.');
        expect(prompt).toContain('<automation-fire-payload trigger="api">\nError rate 2.3% after deploy 4821\nstack...');

        queue.complete(queue.ids()[0]);
        await until(() => !manager.isRunning(schedule.id, REPO_ID));
        expect(manager.getRunHistory(REPO_ID, schedule.id)[0]).toMatchObject({ status: 'completed', trigger: 'api' });
    });

    it('queues fires behind a running run and drains them in order', async () => {
        const schedule = await addSchedule();
        await manager.createApiToken(REPO_ID, schedule.id);

        await manager.fire(REPO_ID, schedule.id, 'first');
        expect(await manager.fire(REPO_ID, schedule.id, 'second')).toEqual({ status: 'queued', position: 1 });
        expect(await manager.fire(REPO_ID, schedule.id, 'third')).toEqual({ status: 'queued', position: 2 });
        expect(queue.ids()).toHaveLength(1);

        queue.complete(queue.ids()[0]);
        await until(() => queue.ids().length === 2);
        expect(queue.prompt(queue.ids()[1])).toContain('\nsecond\n');

        queue.complete(queue.ids()[1]);
        await until(() => queue.ids().length === 3);
        expect(queue.prompt(queue.ids()[2])).toContain('\nthird\n');
    });

    it('refuses a fire when the wait queue is full', async () => {
        const schedule = await addSchedule();
        await manager.createApiToken(REPO_ID, schedule.id);
        await manager.fire(REPO_ID, schedule.id);
        for (let i = 0; i < MAX_PENDING_FIRES; i++) await manager.fire(REPO_ID, schedule.id);

        const error = await manager.fire(REPO_ID, schedule.id).catch(e => e);
        expect(error).toBeInstanceOf(ScheduleFireError);
        expect(error.code).toBe('queue-full');
    });

    it('refuses fires past the hourly limit', async () => {
        const schedule = await addSchedule();
        await manager.createApiToken(REPO_ID, schedule.id);
        for (let i = 0; i < 30; i++) {
            const result = await manager.fire(REPO_ID, schedule.id);
            if (result.status === 'started') queue.complete(queue.ids().at(-1)!);
            await until(() => !manager.isRunning(schedule.id, REPO_ID));
        }
        await expect(manager.fire(REPO_ID, schedule.id)).rejects.toMatchObject({ code: 'rate-limited' });
    });

    it('refuses a fire on a paused schedule', async () => {
        const schedule = await addSchedule({ status: 'paused' });
        await manager.createApiToken(REPO_ID, schedule.id);
        await expect(manager.fire(REPO_ID, schedule.id)).rejects.toMatchObject({ code: 'inactive' });
        expect(queue.enqueue).not.toHaveBeenCalled();
    });

    it('drops waiting fires when the token is deleted', async () => {
        const schedule = await addSchedule();
        await manager.createApiToken(REPO_ID, schedule.id);
        await manager.fire(REPO_ID, schedule.id);
        await manager.fire(REPO_ID, schedule.id, 'waiting');
        await manager.deleteApiToken(REPO_ID, schedule.id);

        queue.complete(queue.ids()[0]);
        await until(() => !manager.isRunning(schedule.id, REPO_ID));
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(queue.ids()).toHaveLength(1);
    });

    it('tags a Run now as manual and passes its text', async () => {
        const schedule = await addSchedule();
        const done = manager.triggerRun(REPO_ID, schedule.id, 'look at PR 12');
        await until(() => queue.ids().length === 1);
        expect(queue.prompt(queue.ids()[0])).toContain('<automation-fire-payload trigger="manual">\nlook at PR 12');
        queue.complete(queue.ids()[0]);
        expect(await done).toMatchObject({ trigger: 'manual', summary: 'look at PR 12', status: 'completed' });
    });
});

describe('ScheduleManager API trigger on repo schedules', () => {
    let dataDir: string;
    let rootPath: string;
    let overrides: RepoScheduleOverrideStore;
    let manager: ScheduleManager;

    beforeEach(async () => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-api-repo-'));
        rootPath = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-api-root-'));
        fs.mkdirSync(path.join(rootPath, '.github', 'schedules'), { recursive: true });
        fs.writeFileSync(path.join(rootPath, '.github', 'schedules', 'deploy-check.yaml'), 'name: Deploy check\ntarget: deploy.md\n');
        overrides = new RepoScheduleOverrideStore(dataDir);
        manager = new ScheduleManager(new ScheduleYamlPersistence(dataDir), null, overrides, dataDir);
        await manager.registerWorkspacePath(REPO_ID, rootPath);
    });

    afterEach(() => {
        manager.dispose();
        fs.rmSync(dataDir, { recursive: true, force: true });
        fs.rmSync(rootPath, { recursive: true, force: true });
    });

    it('keeps the token hash out of the checked-in YAML', async () => {
        const token = await manager.createApiToken(REPO_ID, 'repo:deploy-check');
        expect(overrides.load(REPO_ID)['repo:deploy-check'].api?.tokenHash).toBe(hashApiToken(token));
        const yaml = fs.readFileSync(path.join(rootPath, '.github', 'schedules', 'deploy-check.yaml'), 'utf-8');
        expect(yaml).not.toContain('tokenHash');

        await manager.reloadRepoSchedules(REPO_ID);
        expect(manager.getSchedule(REPO_ID, 'repo:deploy-check')?.api?.tokenHash).toBe(hashApiToken(token));
    });

    it('carries the API trigger across a move to user and back', async () => {
        const token = await manager.createApiToken(REPO_ID, 'repo:deploy-check');
        const user = await manager.moveSchedule(REPO_ID, 'repo:deploy-check', 'user');
        expect(user.api?.tokenHash).toBe(hashApiToken(token));
        expect(overrides.load(REPO_ID)['repo:deploy-check']).toBeUndefined();

        const repo = await manager.moveSchedule(REPO_ID, user.id, 'repo');
        expect(repo.api?.tokenHash).toBe(hashApiToken(token));
        const yaml = fs.readFileSync(path.join(rootPath, '.github', 'schedules', 'deploy-check.yaml'), 'utf-8');
        expect(yaml).not.toContain('tokenHash');
    });
});
