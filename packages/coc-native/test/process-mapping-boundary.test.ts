/**
 * N-API boundary tests for the process store's domain mapping.
 *
 * `rust/core/tests/process_mapping.rs` pins `store::domain` against forge's
 * pre-port `SqliteProcessStore` (golden.json); dates there are only checked
 * for presence. This replays the raw-row cases through `NativeProcessStore`'s
 * domain reads, where `Date`s are revived, and compares everything: values,
 * `Date`s and key order. forge's `sqlite-process-store-golden.test.ts`
 * replays the whole golden through the store.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';

import { afterEach, describe, expect, it } from 'vitest';

import { initializeProcessDatabase, NativeProcessStore } from '../src/process-store';
import { NativeDatabase } from '../src/sqlite';

type Row = Record<string, string | number | null>;
interface Golden {
    processRows: Array<{ name: string; row: Row; turns: Row[]; getProcess: unknown; getProcessInfo: unknown; bySdk: unknown; history: { process: unknown; page: { turns: unknown; hasMore: boolean; totalTurns: number; historyRevision: number } } }>;
    turnProcessRow: Row;
    turnRows: Array<{ name: string; row: Row; getConversationTurns: unknown; getPinnedTurns?: unknown; getProcess: unknown }>;
    workspaceRows: Array<{ name: string; row: Row; read: unknown }>;
}

const fixtures = path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'process_mapping');
const golden: Golden = JSON.parse(fs.readFileSync(path.join(fixtures, 'golden.json'), 'utf8'));
const { tagger } = createRequire(__filename)(path.join(fixtures, 'scenarios.cjs')) as { tagger: (runStart: number) => (value: unknown) => unknown };
// Fixture dates are in the past; nothing is "now".
const tag = tagger(Date.now() + 60_000);

const dirs: string[] = [];
const databases: NativeDatabase[] = [];
afterEach(() => {
    for (const db of databases.splice(0)) db.close();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function open(): { db: NativeDatabase; store: NativeProcessStore } {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'process-mapping-')));
    dirs.push(dir);
    const db = new NativeDatabase(path.join(dir, 'store.db'));
    databases.push(db);
    initializeProcessDatabase(db);
    return { db, store: new NativeProcessStore(db) };
}

function insert(db: NativeDatabase, table: string, row: Row): void {
    const columns = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...columns.map(c => row[c]));
}

/** Same values, same key order. */
function expectSame(actual: unknown, expected: unknown): void {
    const json = JSON.parse(JSON.stringify(tag(actual) ?? null));
    expect(json).toEqual(expected ?? null);
    expect(JSON.stringify(json)).toBe(JSON.stringify(expected ?? null));
}

describe('process store domain reads (golden)', () => {
    it('maps process rows as forge did', async () => {
        const { db, store } = open();
        for (const item of golden.processRows) {
            insert(db, 'processes', item.row);
            for (const turn of item.turns) insert(db, 'conversation_turns', turn);
        }
        for (const item of golden.processRows) {
            const id = item.row.id as string;
            expectSame(await store.getDomainProcess(id), item.getProcess);
            expectSame(store.getDomainProcessHead(id, true), item.getProcessInfo);
            if (item.row.sdk_session_id) expectSame(store.getDomainProcessBySdkSessionId(item.row.sdk_session_id as string), item.bySdk);
            const page = await store.getDomainHistory(id, undefined, 1);
            expectSame(page!.process, item.history.process);
            expectSame(page!.turns, item.history.page.turns);
            expect(page!.process.conversationTurns).toBe(page!.turns);
            expect([page!.hasMore, page!.totalTurns, page!.historyRevision])
                .toEqual([item.history.page.hasMore, item.history.page.totalTurns, item.history.page.historyRevision]);
        }
    });

    it('maps turn rows as forge did', async () => {
        const { db, store } = open();
        insert(db, 'processes', golden.turnProcessRow);
        for (const item of golden.turnRows) insert(db, 'conversation_turns', item.row);
        db.prepare('UPDATE conversation_turns SET pinned_at = ? WHERE pinned_at IS NULL').run('2025-03-01T10:01:00.000Z');
        const pooled = await store.getDomainConversationTurns('t');
        const all = store.getDomainTurns('t');
        const pinned = store.getDomainPinnedTurns('t');
        golden.turnRows.forEach((item, index) => {
            expectSame(pooled.find(t => t.turnIndex === index), item.getConversationTurns);
            expectSame(all.find(t => t.turnIndex === index), item.getProcess);
            expectSame(pinned.find(t => t.turnIndex === index), item.getPinnedTurns);
        });
    });

    it('maps workspace rows as forge did', () => {
        const { db, store } = open();
        for (const item of golden.workspaceRows) insert(db, 'workspaces', item.row);
        const read = store.getDomainWorkspaces();
        for (const item of golden.workspaceRows) expectSame(read.find(w => w.id === item.row.id), item.read);
    });

    it('revives dates as Date objects', async () => {
        const { db, store } = open();
        const item = golden.processRows[1];
        insert(db, 'processes', item.row);
        for (const turn of item.turns) insert(db, 'conversation_turns', turn);
        const process = (await store.getDomainProcess(item.row.id as string))!;
        expect(process.startTime).toBeInstanceOf(Date);
        expect(process.conversationTurns[0].timestamp).toBeInstanceOf(Date);
        expect(process.conversationTurns[0].toolCalls[0].startTime).toBeInstanceOf(Date);
        expect(process.conversationTurns[0].timeline[0].toolCall.endTime).toBeInstanceOf(Date);
    });
});
