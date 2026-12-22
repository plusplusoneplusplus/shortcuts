/**
 * End-to-end parity for coc's schedule YAML writers after they moved to
 * coc-native.
 *
 * `coc-native`'s `rust/core/tests/fixtures/schedule_store/golden.json`
 * recorded what the pre-port ScheduleYamlPersistence (writes, deletes and
 * the legacy `schedules.json` migration), ScheduleManager's
 * `.github/schedules/` writer and ScheduleSnapshotRepository did on disk and
 * in `schedule_runs`. This replays it through coc's classes, so the queueing,
 * logging, js-yaml reads and error handling around the native calls are
 * checked too. Error texts are Linux's; elsewhere only failure is compared.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { ScheduleYamlPersistence } from '../../src/server/schedule/schedule-yaml-persistence';
import { ScheduleManager } from '../../src/server/schedule/schedule-manager';
import { ScheduleSnapshotRepository } from '../../src/server/schedule/schedule-snapshot-repository';
import { getServerLogger } from '../../src/server/logging/server-logger';
import type { ProcessStore } from '@plusplusoneplusplus/forge';

/* eslint-disable @typescript-eslint/no-explicit-any */
const nativeEntry = createRequire(__filename).resolve('@plusplusoneplusplus/coc-native');
const nativeRoot = path.resolve(path.dirname(nativeEntry), '..', '..');
const golden: any = JSON.parse(fs.readFileSync(
    path.join(nativeRoot, 'rust', 'core', 'tests', 'fixtures', 'schedule_store', 'golden.json'), 'utf-8'));

const isLinux = process.platform === 'linux';

function rel(root: string, text: string): string {
    return String(text).split(root).join('<root>').replace(/\\/g, '/');
}

function setup(root: string, files: Record<string, string | null> | undefined): void {
    for (const [relPath, content] of Object.entries(files ?? {})) {
        const full = path.join(root, relPath);
        if (content === null) {
            fs.mkdirSync(full, { recursive: true });
        } else {
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, content, 'utf-8');
        }
    }
}

function tree(root: string): unknown[] {
    const out: unknown[] = [];
    const walk = (dir: string, prefix: string): void => {
        for (const name of fs.readdirSync(dir).sort()) {
            const full = path.join(dir, name);
            const relPath = prefix ? `${prefix}/${name}` : name;
            if (fs.statSync(full).isDirectory()) {
                out.push({ path: relPath, dir: true });
                walk(full, relPath);
            } else {
                out.push({ path: relPath, content: fs.readFileSync(full, 'utf-8') });
            }
        }
    };
    walk(root, '');
    return out;
}

let root: string;

beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-sched-parity-')));
});

afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
});

describe('ScheduleYamlPersistence parity', () => {
    for (const scenario of golden.persistence) {
        it(`replays ${scenario.name}`, async () => {
            setup(root, scenario.setup);
            const logs: any[] = [];
            const logger = getServerLogger();
            for (const level of ['info', 'warn'] as const) {
                vi.spyOn(logger, level).mockImplementation(((obj: any, msg?: string) => {
                    if (typeof msg === 'string' && msg.includes('migrat')) {
                        logs.push(JSON.parse(JSON.stringify({
                            level, msg, repoId: obj?.repoId, count: obj?.count, version: obj?.version,
                            message: obj?.message === undefined ? undefined : rel(root, obj.message),
                        })));
                    }
                }) as any);
            }
            const persistence = new ScheduleYamlPersistence(root) as any;
            for (const [index, [op, ...args]] of scenario.ops.entries()) {
                logs.length = 0;
                const expected = scenario.results[index];
                let error: unknown;
                try {
                    await persistence[op](...args);
                } catch (err) {
                    error = err;
                }
                if (expected.error === undefined) {
                    expect(error).toBeUndefined();
                    // The JSON migration logs JSON.parse and fs texts; those are Linux's.
                    if (isLinux) expect(logs).toEqual(expected.logs);
                    else expect(logs.map(l => [l.msg, l.repoId])).toEqual(expected.logs.map((l: any) => [l.msg, l.repoId]));
                } else {
                    expect(error).toBeInstanceOf(Error);
                    if (isLinux) {
                        expect(rel(root, (error as Error).message)).toBe(expected.error);
                        expect((error as NodeJS.ErrnoException).code).toBe(expected.code);
                    }
                }
            }
            expect(tree(root)).toEqual(scenario.tree);
        });
    }
});

describe('ScheduleManager repo schedule writer parity', () => {
    it('writes .github/schedules files', async () => {
        for (const testCase of golden.repoYaml) {
            const workspace = fs.mkdtempSync(path.join(root, 'ws-'));
            let error: string | null = null;
            try {
                await (ScheduleManager.prototype as any).writeRepoScheduleYaml.call({}, workspace, 'stem', testCase.entry, testCase.repoId);
            } catch (err) {
                error = (err as Error).message;
            }
            expect(error).toBe(testCase.error);
            expect(tree(workspace)).toEqual(testCase.tree);
        }
    });
});

const SCHEDULE_RUNS_SQL = `CREATE TABLE IF NOT EXISTS schedule_runs (
    id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, repo_id TEXT NOT NULL, started_at TEXT NOT NULL,
    completed_at TEXT, status TEXT NOT NULL, trigger TEXT NOT NULL DEFAULT 'cron', summary TEXT,
    error TEXT, duration_ms INTEGER, process_id TEXT, task_id TEXT)`;

describe('ScheduleSnapshotRepository parity', () => {
    for (const scenario of golden.snapshot) {
        it(`replays ${scenario.name}`, () => {
            const db = new NativeDatabase(':memory:');
            try {
                db.exec(SCHEDULE_RUNS_SQL);
                for (const r of scenario.rows ?? []) {
                    db.prepare(`INSERT INTO schedule_runs (id, schedule_id, repo_id, started_at, completed_at, status, trigger, summary, error, duration_ms, process_id, task_id)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(r.id, r.scheduleId, r.repoId, r.startedAt, r.completedAt ?? null, r.status,
                        r.trigger ?? 'cron', r.summary ?? null, r.error ?? null, r.durationMs ?? null, r.processId ?? null, r.taskId ?? null);
                }
                setup(root, scenario.setup);
                const store = { getDatabase: () => db } as unknown as ProcessStore;
                const repo = new ScheduleSnapshotRepository() as any;
                const errors: string[] = [];
                const written = scenario.mode ? repo[scenario.mode](root, store, scenario.snapshots, errors) : null;
                expect(written).toBe(scenario.written);
                const relErrors = errors.map(e => rel(root, e));
                if (isLinux) expect(relErrors).toEqual(scenario.errors);
                else expect(relErrors).toHaveLength(scenario.errors.length);
                expect(tree(root)).toEqual(scenario.tree);
                expect(db.prepare('SELECT * FROM schedule_runs ORDER BY id').all()).toEqual(scenario.dbRows);
                const collected = repo.collect(root, store);
                expect(JSON.parse(JSON.stringify(collected.snapshots.map((s: any) => ({ repoId: s.repoId, scheduleRuns: s.scheduleRuns })))))
                    .toEqual(scenario.collectedRuns);
                expect(repo.countScheduleRuns(store)).toBe(scenario.count);
            } finally {
                db.close();
            }
        });
    }

    it('counts zero runs without a table', () => {
        const db = new NativeDatabase(':memory:');
        try {
            const store = { getDatabase: () => db } as unknown as ProcessStore;
            expect(new ScheduleSnapshotRepository().countScheduleRuns(store)).toBe(golden.missingTable.count);
            expect(() => new ScheduleSnapshotRepository().deleteScheduleRuns(store)).not.toThrow();
        } finally {
            db.close();
        }
    });
});
