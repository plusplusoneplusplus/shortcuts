/**
 * N-API boundary tests for the schedule YAML writers, the snapshot's
 * `schedule_runs` export and import, and the repo event diff.
 *
 * `rust/core/tests/schedule_store.rs` and `rust/core/tests/repo_event_diff.rs`
 * pin the Rust core against the TypeScript it replaced. This replays the same
 * goldens through the wrapper, so the crossing (JSON key order, dropped
 * `undefined` fields, rejected promises with Node's `fs` text and `code`,
 * numbers in SQLite rows) is checked as callers see it. coc's
 * `schedule-store-parity.test.ts` replays the same golden through coc's
 * classes, the JSON migration included.
 */

import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { NativeDatabase } from '../src/sqlite';
import {
    countScheduleRuns,
    deleteAllScheduleRuns,
    deleteRepoScheduleYamls,
    deleteScheduleYaml,
    diffRepoItems,
    importSnapshotScheduleRuns,
    loadNativeScheduleStore,
    MAX_REPO_EVENT_SNAPSHOT_ITEMS,
    REPO_EVENT_SNAPSHOT_RETENTION_MS,
    saveRepoScheduleYamls,
    saveScheduleYaml,
    snapshotScheduleRuns,
    writeRepoScheduleYaml,
    writeSnapshotScheduleYamls,
} from '../src/schedule-store';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fixtures = join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures');
const store: any = JSON.parse(fs.readFileSync(join(fixtures, 'schedule_store', 'golden.json'), 'utf8'));
const diffGolden: any = JSON.parse(fs.readFileSync(join(fixtures, 'repo_event_diff', 'golden.json'), 'utf8'));

const isLinux = process.platform === 'linux';

function tempRoot(): string {
    return fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'coc-sched-store-')));
}

function rel(root: string, text: string): string {
    return text.split(root).join('<root>').replace(/\\/g, '/');
}

function setup(root: string, files: Record<string, string | null> | undefined): void {
    for (const [relPath, content] of Object.entries(files ?? {})) {
        const full = join(root, relPath);
        if (content === null) {
            fs.mkdirSync(full, { recursive: true });
        } else {
            fs.mkdirSync(join(full, '..'), { recursive: true });
            fs.writeFileSync(full, content, 'utf-8');
        }
    }
}

function tree(root: string): unknown[] {
    const out: unknown[] = [];
    const walk = (dir: string, prefix: string): void => {
        for (const name of fs.readdirSync(dir).sort()) {
            const full = join(dir, name);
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

/** Golden errors are Linux's; elsewhere the OS words differ, so only failure is compared. */
function expectError(actual: unknown, expected: { error?: string; code?: string | null } | undefined, root: string): void {
    if (!expected?.error) {
        expect(actual).toBeUndefined();
        return;
    }
    expect(actual).toBeInstanceOf(Error);
    if (isLinux) {
        expect(rel(root, (actual as Error).message)).toBe(expected.error);
        expect((actual as NodeJS.ErrnoException).code).toBe(expected.code);
    }
}

describe('schedule store capability', () => {
    it('loads from the addon', () => {
        expect(typeof loadNativeScheduleStore().saveScheduleYaml).toBe('function');
    });
});

describe('schedule YAML files', () => {
    for (const scenario of store.persistence) {
        if (scenario.ops.some((op: unknown[]) => op[0] === 'migrateAllFromJson')) continue;
        it(`replays ${scenario.name}`, async () => {
            const root = tempRoot();
            try {
                setup(root, scenario.setup);
                for (const [index, [op, repoId, arg]] of scenario.ops.entries()) {
                    const dir = join(root, 'repos', repoId, 'schedules');
                    let error: unknown;
                    try {
                        if (op === 'saveSchedule') await saveScheduleYaml(dir, arg);
                        else if (op === 'saveRepo') await saveRepoScheduleYamls(dir, arg);
                        else if (op === 'deleteSchedule') await deleteScheduleYaml(dir, arg);
                        else await deleteRepoScheduleYamls(dir);
                    } catch (err) {
                        error = err;
                    }
                    expectError(error, scenario.results[index], root);
                }
                expect(tree(root)).toEqual(scenario.tree);
            } finally {
                fs.rmSync(root, { recursive: true, force: true });
            }
        });
    }

    it('writes repo schedule files', async () => {
        for (const testCase of store.repoYaml) {
            const root = tempRoot();
            try {
                let error: string | null = null;
                try {
                    await writeRepoScheduleYaml(join(root, '.github', 'schedules'), 'stem', testCase.entry, testCase.repoId);
                } catch (err) {
                    error = (err as Error).message;
                }
                expect(error).toBe(testCase.error);
                expect(tree(root)).toEqual(testCase.tree);
            } finally {
                fs.rmSync(root, { recursive: true, force: true });
            }
        }
    });
});

const SCHEDULE_RUNS_SQL = `CREATE TABLE IF NOT EXISTS schedule_runs (
    id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, repo_id TEXT NOT NULL, started_at TEXT NOT NULL,
    completed_at TEXT, status TEXT NOT NULL, trigger TEXT NOT NULL DEFAULT 'cron', summary TEXT,
    error TEXT, duration_ms INTEGER, process_id TEXT, task_id TEXT)`;

/**
 * Stand-in for coc's js-yaml read of existing ids: the fixtures' files hold
 * `id:` on its own line or are unparseable.
 */
function existingIds(dir: string): string[] {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
    return fs.readdirSync(dir)
        .filter(name => name.endsWith('.yaml') && fs.statSync(join(dir, name)).isFile())
        .flatMap(name => fs.readFileSync(join(dir, name), 'utf-8').split('\n'))
        .filter(line => line.startsWith('id: ') && !line.startsWith('id: ['))
        .map(line => line.slice(4));
}

describe('snapshot schedule files and runs', () => {
    for (const scenario of store.snapshot) {
        it(`replays ${scenario.name}`, () => {
            const root = tempRoot();
            const db = new NativeDatabase(':memory:');
            try {
                db.exec(SCHEDULE_RUNS_SQL);
                for (const r of scenario.rows ?? []) {
                    db.prepare(`INSERT INTO schedule_runs (id, schedule_id, repo_id, started_at, completed_at, status, trigger, summary, error, duration_ms, process_id, task_id)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(r.id, r.scheduleId, r.repoId, r.startedAt, r.completedAt ?? null, r.status,
                        r.trigger ?? 'cron', r.summary ?? null, r.error ?? null, r.durationMs ?? null, r.processId ?? null, r.taskId ?? null);
                }
                setup(root, scenario.setup);
                const errors: string[] = [];
                let written = 0;
                for (const snap of scenario.snapshots) {
                    if (!snap.repoId) continue;
                    const dir = join(root, 'repos', snap.repoId, 'schedules');
                    const merge = scenario.mode === 'writeMerge';
                    try {
                        writeSnapshotScheduleYamls(dir, snap.schedules, merge ? existingIds(dir) : undefined);
                        importSnapshotScheduleRuns(db, snap.repoId, snap.scheduleRuns);
                        written++;
                    } catch (err) {
                        errors.push(`Failed to ${merge ? 'merge' : 'write'} schedule files for ${snap.repoId}: ${rel(root, (err as Error).message)}`);
                    }
                }
                if (scenario.mode) expect(written).toBe(scenario.written);
                if (isLinux) expect(errors).toEqual(scenario.errors);
                else expect(errors).toHaveLength(scenario.errors.length);
                expect(tree(root)).toEqual(scenario.tree);
                expect(db.prepare('SELECT * FROM schedule_runs ORDER BY id').all()).toEqual(scenario.dbRows);

                const runs = snapshotScheduleRuns(db);
                const expected = scenario.collectedRuns.filter((group: any) => group.scheduleRuns.length > 0);
                expect([...runs.keys()].sort()).toEqual(expected.map((group: any) => group.repoId));
                for (const group of expected) {
                    expect(JSON.stringify(runs.get(group.repoId))).toBe(JSON.stringify(group.scheduleRuns));
                }
                expect(countScheduleRuns(db)).toBe(scenario.count);
                deleteAllScheduleRuns(db);
                expect(countScheduleRuns(db)).toBe(0);
            } finally {
                db.close();
                fs.rmSync(root, { recursive: true, force: true });
            }
        });
    }

    it('throws when the table is missing', () => {
        const db = new NativeDatabase(':memory:');
        try {
            expect(() => countScheduleRuns(db)).toThrow();
            expect(() => snapshotScheduleRuns(db)).toThrow();
        } finally {
            db.close();
        }
    });
});

describe('repo event diff', () => {
    it('exports the same limits as the Rust core', () => {
        const limits = loadNativeScheduleStore().repoEventSnapshotLimits();
        expect(limits).toEqual({ retentionMs: REPO_EVENT_SNAPSHOT_RETENTION_MS, maxItems: MAX_REPO_EVENT_SNAPSHOT_ITEMS });
        expect(diffGolden.retentionMs).toBe(REPO_EVENT_SNAPSHOT_RETENTION_MS);
        expect(diffGolden.maxItems).toBe(MAX_REPO_EVENT_SNAPSHOT_ITEMS);
    });

    it('replays the golden polls', () => {
        for (const [index, testCase] of diffGolden.cases.entries()) {
            const input = { ...testCase.input, nowMs: testCase.input.nowMs === 'NaN' ? NaN : testCase.input.nowMs };
            let actual: unknown;
            try {
                actual = { ok: diffRepoItems(input) };
            } catch (err) {
                actual = { error: (err as Error).message };
            }
            // Text equality: key order is part of the contract.
            expect(JSON.stringify(actual), `case ${index}`).toBe(JSON.stringify(testCase.output));
        }
    });
});
