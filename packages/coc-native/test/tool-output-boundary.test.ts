/**
 * N-API boundary tests for tool output stored once per turn.
 *
 * `rust/core/tests/tool_output.rs` pins `store::tool_output` against the
 * TypeScript it replaced (forge's `tool-output-dedupe`). This replays the
 * same golden through the process store as forge uses it: turn inserts pack
 * the columns, every turn read (sync rows, pooled JSON reads, history pages)
 * resolves them, and the compaction batches rewrite old rows.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { initializeProcessDatabase, NativeProcessStore, processResultText } from '../src/process-store';
import { NativeDatabase } from '../src/sqlite';

interface Golden {
    pack: Array<{ name: string; timeline: string; toolCalls: string | null; packed: { timeline: string; toolCalls: string | null } }>;
    unpack: Array<{ name: string; timeline: string | null; toolCalls: string | null; restored: { timeline: string | null; toolCalls: string | null } }>;
    compactTurn: Array<{ name: string; timeline: string | null; toolCalls: string | null; compacted: { timeline: string; toolCalls: string | null } | null }>;
    compactResult: Array<{ input: string | null; compacted: string | null }>;
    resultText: Array<{ input: string; text: string }>;
}

const golden: Golden = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'tool_output', 'golden.json'), 'utf8'),
);

const dirs: string[] = [];
const databases: NativeDatabase[] = [];
afterEach(() => {
    for (const db of databases.splice(0)) db.close();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function open(): { db: NativeDatabase; store: NativeProcessStore } {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tool-output-')));
    dirs.push(dir);
    const db = new NativeDatabase(path.join(dir, 'processes.db'));
    databases.push(db);
    initializeProcessDatabase(db);
    const store = new NativeProcessStore(db);
    store.insertProcess({ id: 'p', workspace_id: 'ws', status: 'completed', start_time: '2026-01-01T00:00:00.000Z', stale: 0, archived: 0 });
    return { db, store };
}

const turn = (turnIndex: number, toolCalls: string | null, timeline: string | null) => ({
    process_id: 'p', turn_index: turnIndex, role: 'assistant', content: 'c', timestamp: '2026-01-01T00:00:00.000Z',
    streaming: 0, interrupted: 0, tool_calls: toolCalls, timeline,
});

function stored(db: NativeDatabase): Array<{ tool_calls: string | null; timeline: string | null }> {
    return db.prepare('SELECT tool_calls, timeline FROM conversation_turns ORDER BY turn_index').all();
}

const columns = (row: Record<string, unknown>) => ({ toolCalls: row.tool_calls ?? null, timeline: row.timeline ?? null });

describe('turn inserts store shared tool values once', () => {
    it('packs every golden turn as the TypeScript did', () => {
        const { db, store } = open();
        store.insertTurns(golden.pack.map((c, index) => turn(index, c.toolCalls, c.timeline)));
        expect(stored(db).map(columns)).toEqual(golden.pack.map(c => c.packed));
    });
});

describe('turn reads resolve the markers', () => {
    it('every read path returns what the TypeScript restore did', async () => {
        const { db, store } = open();
        store.insertTurns(golden.unpack.map((_, index) => turn(index, null, '[]')));
        const update = db.prepare('UPDATE conversation_turns SET tool_calls = ?, timeline = ? WHERE turn_index = ?');
        golden.unpack.forEach((c, index) => update.run(c.toolCalls, c.timeline, index));
        const expected = golden.unpack.map(c => c.restored);

        expect(store.getTurnRows('p').map(columns)).toEqual(expected);
        expect(store.getProcess('p')!.turns.map(columns)).toEqual(expected);
        expect((await store.getProcessAsync('p'))!.turns.map(columns)).toEqual(expected);
        expect(store.getProcessHistory('p', undefined, 200)!.turns.map(columns)).toEqual(expected);
        expect((await db.getConversationTurns('p')).map(columns)).toEqual(expected);
        expect((await db.getAllProcesses({}))[0].turns!.map(columns)).toEqual(expected);
        expect(store.truncateTurns('p', 0).map(columns)).toEqual(expected);
    });

    it('a streaming upsert packs its timeline and reads it back', async () => {
        const { db } = open();
        const c = golden.pack[0];
        await db.upsertStreamingTurn('p', 'partial', true, c.timeline, '2026-01-01T00:00:00.000Z');
        expect(stored(db)[0].timeline).toBe(c.packed.timeline);
        const restored = golden.unpack.find(u => u.name === `packed ${c.name}`)!;
        expect((await db.getConversationTurns('p'))[0].timeline).toBe(restored.restored.timeline);
    });
});

describe('compaction batches', () => {
    it('rewrite stored turns as the TypeScript compactStoredTurn did', () => {
        const { db, store } = open();
        store.insertTurns(golden.compactTurn.map((_, index) => turn(index, null, '[]')));
        const update = db.prepare('UPDATE conversation_turns SET tool_calls = ?, timeline = ? WHERE turn_index = ?');
        golden.compactTurn.forEach((c, index) => update.run(c.toolCalls, c.timeline, index));

        let after = 0;
        let rewritten = 0;
        for (;;) {
            const batch = store.compactTurnToolOutput(after, 7);
            if (batch.scanned === 0) break;
            after = batch.lastId;
            rewritten += batch.rewritten;
        }
        expect(rewritten).toBe(golden.compactTurn.filter(c => c.compacted).length);
        expect(stored(db).map(columns)).toEqual(golden.compactTurn.map(c => c.compacted ?? { toolCalls: c.toolCalls, timeline: c.timeline }));
    });

    it('drop turn-only fields from stored results as the TypeScript compactStoredProcessResult did', () => {
        const { db, store } = open();
        const ids = golden.compactResult.map((_, index) => `r${index}`);
        ids.forEach(id => store.insertProcess({ id, workspace_id: 'ws', status: 'completed', start_time: '2026-01-01T00:00:00.000Z', stale: 0, archived: 0 }));
        golden.compactResult.forEach((c, index) => store.updateProcess(ids[index], { result: c.input }));
        const batch = store.compactProcessResults(0, 1000);
        expect(batch.rewritten).toBe(golden.compactResult.filter(c => c.compacted !== null).length);
        golden.compactResult.forEach((c, index) => {
            const row = db.prepare('SELECT result FROM process_results WHERE process_id = ?').get<{ result: string | null }>(ids[index]);
            expect(row?.result ?? null).toBe(c.compacted ?? c.input);
        });
    });
});

describe('processResultText', () => {
    it('matches the golden for result objects', () => {
        for (const c of golden.resultText) expect(processResultText(JSON.parse(c.input))).toBe(c.text);
    });

    it('keeps strings and writes other values as JSON', () => {
        expect(processResultText('plain')).toBe('plain');
        expect(processResultText([1])).toBe('[1]');
        expect(processResultText(null)).toBe('null');
        expect(processResultText({ response: 'r', sessionId: 's', toolCalls: [1], timeline: [2], pendingSuggestions: ['x'] }))
            .toBe('{"response":"r","sessionId":"s"}');
    });
});
