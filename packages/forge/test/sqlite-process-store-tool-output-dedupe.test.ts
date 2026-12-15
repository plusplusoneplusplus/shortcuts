/**
 * Tool args and output are stored once per turn and read back unchanged;
 * `compactStoredToolOutput` rewrites rows saved before that.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore } from '../src/sqlite-process-store';
import type { AIProcess, ConversationTurn, ToolCall } from '../src/ai/process-types';
import { compactStoredProcessResult, processResultText } from '../src/tool-output-dedupe';

const dirs: string[] = [];
const stores: SqliteProcessStore[] = [];

afterEach(() => {
    for (const store of stores.splice(0)) store.close();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function createStore(): SqliteProcessStore {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-output-dedupe-'));
    dirs.push(dir);
    const store = new SqliteProcessStore({ dbPath: path.join(dir, 'processes.db') });
    stores.push(store);
    return store;
}

function rawDb(store: SqliteProcessStore): NativeDatabase {
    return (store as unknown as { db: NativeDatabase }).db;
}

const BIG = 'x'.repeat(20_000);
const t0 = new Date('2026-01-01T00:00:00Z');
const t1 = new Date('2026-01-01T00:00:01Z');

function call(id: string, overrides: Partial<ToolCall> = {}): ToolCall {
    return { id, name: 'bash', status: 'completed', startTime: t0, endTime: t1, args: { command: `cat ${id}`, n: 1 }, result: `${BIG}-${id}`, ...overrides };
}

function assistantTurn(): ConversationTurn {
    return {
        role: 'assistant',
        content: 'done',
        timestamp: t1,
        turnIndex: 1,
        toolCalls: [call('a'), call('b', { result: 'different from timeline' }), call('c', { args: { other: true } })],
        timeline: [
            { type: 'tool-start', timestamp: t0, toolCall: call('a', { status: 'running', endTime: undefined, result: undefined }) },
            { type: 'tool-complete', timestamp: t1, toolCall: call('a') },
            { type: 'tool-start', timestamp: t0, toolCall: call('b', { status: 'running', endTime: undefined, result: undefined }) },
            { type: 'tool-complete', timestamp: t1, toolCall: call('b') },
            { type: 'tool-complete', timestamp: t1, toolCall: call('c') },
            { type: 'content', timestamp: t1, content: 'done' },
        ],
    };
}

async function seed(store: SqliteProcessStore): Promise<void> {
    const process: AIProcess = {
        id: 'p1', status: 'running', type: 'chat', promptPreview: 'prompt', startTime: t0,
        metadata: { type: 'chat', workspaceId: 'ws-a' },
    };
    await store.addProcess(process);
    await store.appendConversationTurn('p1', (turnIndex) => ({ role: 'user', content: 'go', timestamp: t0, turnIndex, timeline: [] }));
}

function storedColumns(store: SqliteProcessStore): { tool_calls: string; timeline: string } {
    return rawDb(store).prepare("SELECT tool_calls, timeline FROM conversation_turns WHERE role = 'assistant'")
        .get<{ tool_calls: string; timeline: string }>()!;
}

describe('tool output stored once per turn', () => {
    it('reads back exactly what was written', async () => {
        const store = createStore();
        await seed(store);
        const turn = assistantTurn();
        await store.appendConversationTurn('p1', () => turn);

        const read = (await store.getConversationTurns('p1'))[1];
        expect(read.toolCalls).toEqual(turn.toolCalls);
        expect(read.timeline).toEqual(turn.timeline);
    });

    it('keeps each large result once in the row', async () => {
        const store = createStore();
        await seed(store);
        await store.appendConversationTurn('p1', () => assistantTurn());

        const row = storedColumns(store);
        const text = row.tool_calls + row.timeline;
        expect(text.split(`${BIG}-a`).length - 1).toBe(1);
        // b's tool_calls result differs from its timeline result, so both stay.
        expect(text.split(`${BIG}-b`).length - 1).toBe(1);
        expect(text).toContain('different from timeline');
        expect(row.tool_calls).toContain('"resultFrom":"timeline"');
        expect(row.timeline).toContain('"argsFrom":"prev"');
        // c's tool_calls args differ from the timeline's, so they stay.
        expect(row.tool_calls).toContain('"other":true');
    });

    it('streaming upserts read back the same timeline', async () => {
        const store = createStore();
        await seed(store);
        const timeline = assistantTurn().timeline;
        await store.upsertStreamingTurn('p1', 'partial', true, timeline);
        const read = (await store.getConversationTurns('p1'))[1];
        expect(read.timeline).toEqual(timeline);
        expect(storedColumns(store).timeline).toContain('"argsFrom":"prev"');
    });

    it('compactStoredToolOutput rewrites old rows and run results without changing what reads return', async () => {
        const store = createStore();
        await seed(store);
        const turn = assistantTurn();
        await store.appendConversationTurn('p1', () => turn);
        const db = rawDb(store);
        // Rewrite the row the way it was stored before: every copy kept.
        const legacy = (await store.getConversationTurns('p1'))[1];
        const ser = (tc: ToolCall) => ({ ...tc, startTime: tc.startTime.toISOString(), endTime: tc.endTime?.toISOString() });
        db.prepare("UPDATE conversation_turns SET tool_calls = ?, timeline = ? WHERE role = 'assistant'").run(
            JSON.stringify(legacy.toolCalls!.map(ser)),
            JSON.stringify(legacy.timeline.map(item => ({ ...item, timestamp: item.timestamp.toISOString(), toolCall: item.toolCall ? ser(item.toolCall) : undefined }))),
        );
        await store.updateProcess('p1', { status: 'completed', result: JSON.stringify({ response: 'done', sessionId: 's1', toolCalls: legacy.toolCalls, timeline: legacy.timeline }) });
        const before = storedColumns(store);

        const result = store.compactStoredToolOutput({ batchSize: 1 });

        expect(result.turnsScanned).toBe(2);
        expect(result.turnsRewritten).toBe(1);
        expect(result.resultsRewritten).toBe(1);
        expect(result.bytesAfter).toBeLessThan(result.bytesBefore);
        const after = storedColumns(store);
        expect(after.tool_calls.length + after.timeline.length).toBeLessThan(before.tool_calls.length + before.timeline.length);
        const read = (await store.getConversationTurns('p1'))[1];
        expect(read.toolCalls).toEqual(turn.toolCalls);
        expect(read.timeline).toEqual(turn.timeline);
        const process = await store.getProcess('p1');
        expect(JSON.parse(process!.result!)).toEqual({ response: 'done', sessionId: 's1' });

        // A second run finds nothing to do.
        expect(store.compactStoredToolOutput()).toMatchObject({ turnsRewritten: 0, resultsRewritten: 0 });
        store.vacuum();
        expect((await store.getConversationTurns('p1'))[1].toolCalls).toEqual(turn.toolCalls);
    });

    it('vacuumInto writes a readable compacted copy and leaves the source alone', async () => {
        const store = createStore();
        await seed(store);
        const turn = assistantTurn();
        await store.appendConversationTurn('p1', () => turn);
        const target = path.join(dirs[dirs.length - 1], 'copy.db');

        store.vacuumInto(target);

        expect((await store.getConversationTurns('p1'))[1].toolCalls).toEqual(turn.toolCalls);
        const copy = new SqliteProcessStore({ dbPath: target });
        stores.push(copy);
        expect((await copy.getConversationTurns('p1'))[1].toolCalls).toEqual(turn.toolCalls);
    });
});

describe('processResultText', () => {
    it('drops fields the final turn already stores', () => {
        expect(JSON.parse(processResultText({ response: 'r', sessionId: 's', toolCalls: [1], timeline: [2], pendingSuggestions: ['x'] })))
            .toEqual({ response: 'r', sessionId: 's' });
        expect(processResultText('plain')).toBe('plain');
        expect(processResultText([1])).toBe('[1]');
    });

    it('leaves stored results without those fields alone', () => {
        expect(compactStoredProcessResult('{"response":"r"}')).toBeUndefined();
        expect(compactStoredProcessResult('not json "toolCalls"')).toBeUndefined();
        expect(compactStoredProcessResult(null)).toBeUndefined();
        expect(compactStoredProcessResult('{"response":"r","timeline":[]}')).toBe('{"response":"r"}');
    });
});
