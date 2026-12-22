/**
 * N-API boundary tests for the queue and task-group stores' domain mapping
 * and for workspace IDs.
 *
 * `rust/core/tests/queue_domain.rs` and `workspace_id.rs` pin the Rust core
 * against the TypeScript it replaced. This replays the same goldens through
 * the wrappers, so results are checked as callers see them: each result is
 * compared as `JSON.stringify` text (key order included), and the rows each
 * scenario leaves behind as plain values.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { initializeProcessDatabase } from '../src/process-store';
import { NativeQueueStore } from '../src/queue-store';
import { NativeDatabase } from '../src/sqlite';
import { SqliteTaskGroupStore } from '../src/task-group-store';
import { computeWorkspaceId } from '../src/workspace-id';

const fixtures = join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures');

/* eslint-disable @typescript-eslint/no-explicit-any */
const stores: any[] = JSON.parse(readFileSync(join(fixtures, 'queue_domain', 'golden.json'), 'utf8'));
const workspaceIds: any = JSON.parse(readFileSync(join(fixtures, 'workspace_id', 'golden.json'), 'utf8'));

/** forge's `SqliteQueueStore` returned nothing from these; the native store returns counts. */
const VOID_QUEUE_METHODS = new Set(['removeQueueTask', 'clearQueueTasks', 'removeQueueRepoState']);

function encode(value: unknown): string {
    if (value === undefined) return '"<undefined>"';
    if (value instanceof Map) return JSON.stringify([...value.entries()]);
    return JSON.stringify(value);
}

const TABLES: Record<string, string> = {
    queue_tasks: 'SELECT * FROM queue_tasks ORDER BY id',
    queue_repo_state: 'SELECT * FROM queue_repo_state ORDER BY repo_id',
    task_groups: 'SELECT * FROM task_groups ORDER BY workspace_id, group_id',
    task_group_members: 'SELECT * FROM task_group_members ORDER BY id',
};

describe('queue and task-group stores replay the pre-port golden', () => {
    it('has the scenarios', () => {
        expect(stores.length).toBeGreaterThanOrEqual(14);
    });

    for (const scenario of stores) {
        it(scenario.name, () => {
            const db = new NativeDatabase(':memory:');
            try {
                initializeProcessDatabase(db);
                const queue: any = new NativeQueueStore(db);
                const groups: any = new SqliteTaskGroupStore(db);
                scenario.ops.forEach((op: any, index: number) => {
                    const expected = scenario.results[index];
                    const context = `${scenario.name} op ${index} ${op.method ?? op.sql}`;
                    let actual: { json?: string; error?: string };
                    try {
                        if (op.store === 'sql') {
                            db.prepare(op.sql).run(...op.params);
                            actual = { json: 'null' };
                        } else {
                            const store = op.store === 'queue' ? queue : groups;
                            const result = store[op.method](...JSON.parse(op.args));
                            actual = { json: encode(op.store === 'queue' && VOID_QUEUE_METHODS.has(op.method) ? undefined : result) };
                        }
                    } catch (error) {
                        actual = { error: String((error as Error).message) };
                    }
                    if (expected.error === undefined) {
                        expect(actual, context).toEqual({ json: expected.json });
                    } else {
                        expect(actual.error, context).toBeDefined();
                        if (expected.error.startsWith('Invalid persisted')) expect(actual.error, context).toBe(expected.error);
                    }
                });
                for (const [table, sql] of Object.entries(TABLES)) {
                    expect(db.prepare(sql).all(), `${scenario.name}: ${table}`).toEqual(scenario.tables[table]);
                }
            } finally {
                db.close();
            }
        });
    }

    it('returns every repo-state key, unset ones as undefined', () => {
        const db = new NativeDatabase(':memory:');
        try {
            initializeProcessDatabase(db);
            const queue = new NativeQueueStore(db);
            queue.setQueueRepoState('r', false);
            const keys = ['isPaused', 'pauseReason', 'queuePaused', 'queuePausedUntil', 'autopilotPaused',
                'autopilotPausedUntil', 'taskDelayMinutes', 'autopilotTaskDelayMinutes', 'prGate'];
            expect(Object.keys(queue.getQueueRepoState('r')!)).toEqual(keys);
            expect(Object.keys(queue.getAllQueueRepoStates().get('r')!)).toEqual(keys);
        } finally {
            db.close();
        }
    });

    it('defaults linkedAt to now', () => {
        const db = new NativeDatabase(':memory:');
        try {
            initializeProcessDatabase(db);
            const groups = new SqliteTaskGroupStore(db);
            groups.upsertGroup({ groupId: 'g', workspaceId: 'ws', type: 'ralph', status: 'running', createdAt: 'a', updatedAt: 'a' });
            const before = Date.now();
            groups.linkChild('ws', 'g', { role: 'iteration', processId: 'p' });
            const [link] = groups.getChildren('ws', 'g');
            expect(link.linkedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
            // Rust reads the precise system clock while Node's Date.now() can lag it by a
            // tick on Windows, so allow one coarse clock step on either side.
            const step = 20;
            expect(Date.parse(link.linkedAt)).toBeGreaterThanOrEqual(before - step);
            expect(Date.parse(link.linkedAt)).toBeLessThanOrEqual(Date.now() + step);
        } finally {
            db.close();
        }
    });
});

describe('computeWorkspaceId replays the pre-port golden', () => {
    const cases: any[] = process.platform === 'win32' ? workspaceIds.win32 : workspaceIds.posix;

    it('matches on this platform', () => {
        expect(cases.length).toBeGreaterThan(300);
        for (const testCase of cases) {
            const hostname = testCase.hostname === '<undefined>' ? undefined : testCase.hostname;
            expect(computeWorkspaceId(hostname, testCase.rootPath), JSON.stringify(testCase)).toBe(testCase.id);
        }
    });
});
