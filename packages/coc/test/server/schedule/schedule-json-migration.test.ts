/** Schedules of old versions (`schedules.json`), handed to coc-server one by one. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const saveSchedule = vi.hoisted(() => vi.fn(async (_dataDir: string, _repoId: string, _entry: object) => {}));
vi.mock('@plusplusoneplusplus/coc-native', async importOriginal => ({ ...await importOriginal<object>(), saveSchedule }));

import { migrateSchedulesFromJson } from '../../../src/server/schedule/schedule-json-migration';

const entry = (id: string, extra: object = {}) => ({
    id, name: `Schedule ${id}`, target: 'pipelines/test.yaml', cron: '0 9 * * *', params: {}, onFailure: 'notify',
    status: 'active', createdAt: '2026-01-01T00:00:00.000Z', ...extra,
});

describe('schedules.json of old versions', () => {
    let dataDir: string;
    const jsonOf = (repoId: string) => path.join(dataDir, 'repos', repoId, 'schedules.json');
    const write = (repoId: string, content: object | string) => {
        fs.mkdirSync(path.dirname(jsonOf(repoId)), { recursive: true });
        fs.writeFileSync(jsonOf(repoId), typeof content === 'string' ? content : JSON.stringify(content));
    };
    const saved = () => saveSchedule.mock.calls.map(([, repoId, schedule]) => [repoId, schedule]);

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-migration-'));
        saveSchedule.mockReset().mockResolvedValue(undefined);
    });
    afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    it('hands over every schedule of every repo, then deletes the files', async () => {
        write('repo-x', { version: 3, schedules: [entry('a'), entry('b')] });
        write('repo-y', { version: 3, schedules: [entry('c')] });
        fs.mkdirSync(path.join(dataDir, 'repos', 'repo-without', 'schedules'), { recursive: true });
        saveSchedule.mockImplementation(async (_dir, repoId) => { expect(fs.existsSync(jsonOf(repoId))).toBe(true); });
        await migrateSchedulesFromJson(dataDir);
        expect(saved()).toEqual([['repo-x', entry('a')], ['repo-x', entry('b')], ['repo-y', entry('c')]]);
        expect(saveSchedule.mock.calls[0][0]).toBe(dataDir);
        expect([jsonOf('repo-x'), jsonOf('repo-y')].map(file => fs.existsSync(file))).toEqual([false, false]);
    });

    it('fills in what versions 1 and 2 did not have', async () => {
        write('v1', { version: 1, schedules: [entry('a'), entry('b', { targetType: 'script', mode: 'ask' })] });
        write('v2', { version: 2, schedules: [entry('c', { targetType: 'prompt' })] });
        await migrateSchedulesFromJson(dataDir);
        expect(saved()).toEqual([
            ['v1', entry('a', { targetType: 'prompt', mode: 'autopilot' })],
            ['v1', entry('b', { targetType: 'script', mode: 'ask' })],
            ['v2', entry('c', { targetType: 'prompt', mode: 'autopilot' })],
        ]);
    });

    it('keeps the file for the next start when a schedule was not written', async () => {
        write('repo', { version: 3, schedules: [entry('a'), entry('b')] });
        saveSchedule.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('disk full'));
        await migrateSchedulesFromJson(dataDir);
        expect(fs.existsSync(jsonOf('repo'))).toBe(true);
        await migrateSchedulesFromJson(dataDir);
        expect(saved().map(([, schedule]) => (schedule as { id: string }).id)).toEqual(['a', 'b', 'a', 'b']);
        expect(fs.existsSync(jsonOf('repo'))).toBe(false);
    });

    it('leaves a broken file and one of an unknown version alone', async () => {
        write('broken', '{ not valid json }');
        write('future', { version: 99, schedules: [entry('a')] });
        await migrateSchedulesFromJson(dataDir);
        expect(saveSchedule).not.toHaveBeenCalled();
        expect([jsonOf('broken'), jsonOf('future')].map(file => fs.existsSync(file))).toEqual([true, true]);
    });

    it('has nothing to do in a new data folder', async () => {
        await expect(migrateSchedulesFromJson(path.join(dataDir, 'none'))).resolves.toBeUndefined();
    });
});
