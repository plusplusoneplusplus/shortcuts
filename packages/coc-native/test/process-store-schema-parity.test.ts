/**
 * The native process database must match the TypeScript initializer it
 * replaced (forge `sqlite-schema.ts`, schema v42). `fixtures/store/schema-golden.json`
 * holds that initializer's result per scenario: `sqlite_master`,
 * `user_version`, migrated rows and each initialization's error. The Rust
 * suite `rust/core/tests/store_schema.rs` replays the same file without Node.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { resetNativeAddonCache } from '../src/loader';
import {
    initializeProcessDatabase,
    domainTurnJson,
    NativeProcessStore,
    NativeSchemaTooOldError,
    processSchemaInfo,
} from '../src/process-store';
import { NativeDatabase } from '../src/sqlite';

resetNativeAddonCache();

type Step = { sql: string } | { init: true };
interface Dump {
    userVersion: number;
    master: Array<Record<string, unknown>>;
    rows: Record<string, unknown[]>;
}
interface Scenario {
    name: string;
    steps: Step[];
    initErrors: Array<null | { tooOld: number } | { message: string }>;
    expected: Dump;
}

const golden = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'fixtures', 'store', 'schema-golden.json'), 'utf8'),
) as { scenarios: Scenario[] };

const ROW_TABLES = [
    'sentinel_mirror_requests', 'sentinel_mirror_deliveries', 'sentinel_mirror_receipts', 'sentinel_mirror_imports',
    'sentinel_mirror_migrations', 'sentinel_mirror_requests_baileys_archive',
    'sentinel_mirror_deliveries_baileys_archive', 'sentinel_mirror_receipts_baileys_archive', 'wikis',
];

function dump(db: NativeDatabase): Dump {
    const rows: Record<string, unknown[]> = {};
    for (const table of ROW_TABLES) {
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
            rows[table] = db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
        }
    }
    return {
        userVersion: db.pragma('user_version', { simple: true }),
        master: db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all(),
        rows,
    };
}

let dir: string;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-native-store-schema-')); });
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('process database schema parity', () => {
    it.each(golden.scenarios.map(scenario => [scenario.name, scenario] as const))('%s', (name, scenario) => {
        const db = new NativeDatabase(path.join(dir, `${name}.db`));
        try {
            const errors: Scenario['initErrors'] = [];
            for (const step of scenario.steps) {
                if ('sql' in step) { db.exec(step.sql); continue; }
                try {
                    initializeProcessDatabase(db);
                    errors.push(null);
                } catch (error) {
                    if (error instanceof NativeSchemaTooOldError) errors.push({ tooOld: error.version });
                    else errors.push({ message: (error as Error).message.replace(/^\[sqlite:\d+\] /, '') });
                }
            }
            expect(errors).toEqual(scenario.initErrors);
            expect(dump(db)).toEqual(scenario.expected);
        } finally {
            db.close();
        }
    });

    it('reports the schema version the golden was taken at', () => {
        expect(processSchemaInfo()).toEqual({ version: 49, minSupportedVersion: 39 });
    });
});

describe('NativeProcessStore boundary', () => {
    it('passes attachment provenance and source paths to the turn writer', () => {
        expect(JSON.parse(domainTurnJson({
            turnIndex: 1, role: 'user', content: 'hello', attachmentContext: 'context',
            attachmentPaths: ['/tmp/a'], ignored: true,
        }))).toEqual({
            turnIndex: 1, role: 'user', content: 'hello', attachmentContext: 'context',
            attachmentPaths: ['/tmp/a'],
        });
    });

    it('normalizes undefined and booleans, and rejects unknown update columns', () => {
        const db = new NativeDatabase(':memory:');
        try {
            initializeProcessDatabase(db);
            const store = new NativeProcessStore(db);
            store.insertProcess(
                { id: 'p1', workspace_id: 'ws', status: 'running', start_time: 't0', title: undefined, stale: true },
                [{ process_id: 'p1', turn_index: 0, role: 'user', content: 'hi', timestamp: 't0', streaming: false }],
            );
            const record = store.getProcess('p1');
            expect(record?.process).toMatchObject({ id: 'p1', title: null, stale: 1 });
            expect(record?.turns).toHaveLength(1);
            expect(record?.turns[0]).toMatchObject({ role: 'user', streaming: 0 });
            expect(store.getProcess('missing')).toBeUndefined();
            expect(() => store.updateProcess('p1', { 'id = id; --': 1 })).toThrow(/cannot be updated/);
            expect(store.updateProcess('p1', { title: 'T', archived: true })).toBe(1);
            expect(store.getProcessRow('p1')).toMatchObject({ title: 'T', archived: 1 });
            store.markSeen([{ processId: 'p1', seenAt: 's' }]);
            expect(store.getSeenMap('ws')).toEqual({ p1: 's' });
            store.markSeen([{ processId: 'p1', seenAt: null }]);
            expect(store.getSeenMap('ws')).toEqual({});
        } finally {
            db.close();
        }
    });

    it('joins an enclosing NativeDatabase transaction', () => {
        const db = new NativeDatabase(':memory:');
        try {
            initializeProcessDatabase(db);
            const store = new NativeProcessStore(db);
            expect(() => db.transaction(() => {
                store.insertProcess({ id: 'p1', workspace_id: 'ws', status: 'running', start_time: 't0' });
                throw new Error('abort');
            })()).toThrow('abort');
            expect(store.getProcessRow('p1')).toBeUndefined();
        } finally {
            db.close();
        }
    });
});
