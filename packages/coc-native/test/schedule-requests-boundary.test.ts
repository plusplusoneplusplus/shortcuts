/**
 * N-API boundary tests for coc's schedule request bodies and repo-event store.
 *
 * `rust/core/tests/schedule_requests.rs` pins the Rust core against the
 * TypeScript it replaced. This replays the same golden through the wrapper:
 * parse results (keys present with `undefined` included, in order), the
 * mode and provider coercions, and the store scenarios with every
 * `documents` row after each write.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    ITEM_CHAT_RETENTION_MS,
    normalizeScheduleMode,
    normalizeScheduleProvider,
    parseScheduleCreateBody,
    parseScheduleUpdateBody,
    REPO_EVENT_RETENTION_MS,
    RepoEventStore,
    validateScheduleInput,
} from '../src/schedule-requests';
import { NativeDatabase } from '../src/sqlite';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(
    readFileSync(join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'schedule_requests', 'golden.json'), 'utf8'),
);

/** A parse result in the golden's form: keys in order, `[key]` for `undefined`. */
function wire(result: { ok: boolean; value?: object; error?: string }): unknown {
    if (!result.ok) return { ok: false, error: result.error };
    return { ok: true, entries: Object.entries(result.value!).map(([k, v]) => (v === undefined ? [k] : [k, v])) };
}

describe('schedule request bodies', () => {
    it('create bodies match the pre-port TypeScript', () => {
        expect(golden.create.length).toBeGreaterThan(200);
        for (const c of golden.create) {
            expect(validateScheduleInput(c.body), JSON.stringify(c.body)).toEqual(c.validate);
            expect(wire(parseScheduleCreateBody(c.body)), JSON.stringify(c.body)).toStrictEqual(c.result);
        }
    });

    it('update bodies match the pre-port TypeScript', () => {
        expect(golden.update.length).toBeGreaterThan(200);
        for (const c of golden.update) {
            expect(wire(parseScheduleUpdateBody(c.body)), JSON.stringify(c.body)).toStrictEqual(c.result);
        }
    });

    it('keeps a cleared field present as undefined', () => {
        const result = parseScheduleUpdateBody({ provider: '' });
        expect(result.ok && Object.keys(result.value)).toEqual(['provider']);
        expect(result.ok && result.value.provider).toBeUndefined();
    });

    it('coerces modes and providers as before', () => {
        for (const c of golden.modes) expect(normalizeScheduleMode(c.input) ?? null).toBe(c.output);
        for (const c of golden.providers) expect(normalizeScheduleProvider(c.input) ?? null).toBe(c.output);
        expect(normalizeScheduleMode(undefined)).toBeUndefined();
        expect(REPO_EVENT_RETENTION_MS).toBe(golden.constants.repoEventRetentionMs);
        expect(ITEM_CHAT_RETENTION_MS).toBe(golden.constants.itemChatRetentionMs);
    });
});

function dump(db: NativeDatabase): unknown[] {
    return db.prepare('SELECT collection, workspace_id, id, json, updated_at FROM documents ORDER BY collection, workspace_id, id')
        .all<Record<string, unknown>>()
        .map(row => ({ collection: row.collection, workspace_id: row.workspace_id, id: row.id, json: row.json, updated_at: row.updated_at }));
}

function sortedRows(rows: Record<string, unknown>[]): unknown[] {
    return rows.map(row => ({ collection: row.collection, workspace_id: row.workspace_id, id: row.id, json: row.json, updated_at: row.updated_at }));
}

describe('RepoEventStore', () => {
    for (const scenario of golden.scenarios) {
        it(`replays "${scenario.name}"`, () => {
            const db = new NativeDatabase(':memory:');
            let now = 0;
            let store: RepoEventStore<any> | undefined;
            try {
                for (const [index, op] of scenario.ops.entries()) {
                    const what = `${scenario.name} #${index}`;
                    if (op.op === 'advance') continue;
                    if (op.op === 'open') {
                        now = op.now;
                        store = new RepoEventStore(db, () => now);
                        continue;
                    }
                    now = op.now;
                    const args = op.op === 'retainCursors' ? [op.args[0], new Set(op.args[1])] : op.args;
                    const value = (store as any)[op.op](...args);
                    if ('value' in op) {
                        expect(value === undefined, what).toBe(op.undefined);
                        expect(value ?? null, what).toEqual(op.value);
                    } else if (op.table) {
                        expect(dump(db), what).toEqual(sortedRows(op.table));
                    }
                }
            } finally {
                db.close();
            }
        });
    }
});
