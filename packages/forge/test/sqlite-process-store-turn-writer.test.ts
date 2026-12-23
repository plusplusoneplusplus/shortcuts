/**
 * A chat whose turn another process writes (`ProcessTurnWriter`, coc-server
 * with `COC_TURN_OWNER_CODEX=server` and `COC_STORE_OWNER_SQLITE=server`):
 * the store writes nothing of that turn and routes it to the writer; every
 * other chat, and the same chat once let go, is untouched.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SqliteProcessStore, type ProcessTurnWriter } from '../src/sqlite-process-store';
import type { ProcessOutputEvent } from '../src/process-store';

const stores: SqliteProcessStore[] = [];
const dirs: string[] = [];

afterEach(() => {
    for (const store of stores.splice(0)) store.close();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function writer(owned: Set<string>) {
    const calls: unknown[][] = [];
    let bus!: Parameters<ProcessTurnWriter['attach']>[0];
    const fake: ProcessTurnWriter = {
        attach(given) { bus = given; },
        owns: id => owned.has(id),
        emit(id, event) { if (!owned.has(id)) return false; calls.push(['emit', id, event]); return true; },
        complete(id, status, duration) { if (!owned.has(id)) return false; calls.push(['complete', id, status, duration]); return true; },
        live: id => ({ content: `live ${id}`, timeline: [] }),
        async flush(id, streaming) { calls.push(['flush', id, streaming]); },
        // The writer makes the updates from the head it reads.
        async finish(id, turn, updates) {
            calls.push(['finish', id, turn.turnIndex, typeof updates === 'function' ? updates({ promptPreview: 'head' } as never) : updates]);
            return { turnIndex: 7, allTurns: ['all'] };
        },
        approval(id, record) { if (!owned.has(id)) return false; calls.push(['approval', id, record]); return true; },
        nested(id, event) { if (owned.has(id)) calls.push(['nested', id, event]); },
        turnEnded(id) { calls.push(['turnEnded', id]); },
    };
    return { fake, calls, bus: () => bus };
}

async function store() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-writer-'));
    dirs.push(dir);
    const created = new SqliteProcessStore({ dbPath: path.join(dir, 'processes.db') });
    stores.push(created);
    for (const id of ['owned', 'other']) {
        await created.addProcess({
            id, type: 'chat', status: 'running', promptPreview: 'prompt',
            startTime: new Date('2026-01-01T00:00:00Z'),
            metadata: { type: 'chat', workspaceId: 'ws' },
            conversationTurns: [{ role: 'user', content: 'hi', timestamp: new Date('2026-01-01T00:00:00Z'), turnIndex: 0, timeline: [] }],
        });
    }
    return created;
}

it('routes an owned chat\'s turn to the writer and feeds the bus from it', async () => {
    const owned = new Set(['owned']);
    const s = await store();
    const { fake, calls, bus } = writer(owned);
    s.writeTurnsWith(fake);
    const heard: Array<[string, ProcessOutputEvent]> = [];
    for (const id of ['owned', 'other']) s.onProcessOutput(id, event => heard.push([id, event]));

    // Nothing of the reply is written here.
    await s.upsertStreamingTurn('owned', 'partial', true, []);
    expect((await s.getConversationTurns!('owned')).map(turn => turn.role)).toEqual(['user']);
    await s.upsertStreamingTurn('owned', 'partial', false, []);
    await s.requestFlush('owned');
    expect(s.getLiveStreamingTurn('owned')).toEqual({ content: 'live owned', timeline: [] });

    s.emitProcessOutput('owned', 'x');
    s.emitProcessEvent('owned', { type: 'suggestions', suggestions: ['a'] } as ProcessOutputEvent);
    s.emitProcessComplete('owned', 'completed', '1ms');
    s.noteToolApproval('owned', { toolName: 'ask_user', toolCallId: 't1', outcome: 'allow' });
    s.noteToolApproval('other', { toolName: 'ask_user', outcome: 'deny' });
    s.noteNestedToolEvent('owned', { type: 'tool-start', toolCallId: 'n1' });
    expect(heard).toEqual([]);
    // The writer's events reach the bus.
    bus().event('owned', { type: 'chunk', content: 'y' } as ProcessOutputEvent);
    bus().complete('owned', 'completed', '2ms');
    expect(heard).toEqual([
        ['owned', { type: 'chunk', content: 'y' }],
        ['owned', { type: 'complete', status: 'completed', duration: '2ms' }],
    ]);

    let changes = 0;
    s.onProcessChange = () => { changes++; };
    const result = await s.appendConversationTurn('owned', index => ({
        role: 'assistant', content: 'done', timestamp: new Date(0), turnIndex: index, timeline: [],
    }), { filterStreaming: true, additionalUpdates: current => ({ status: 'completed', result: current.promptPreview }) });
    expect(result).toEqual({ turn: { role: 'assistant', content: 'done', timestamp: new Date(0), turnIndex: 7, timeline: [] }, allTurns: ['all'] });
    expect(changes).toBe(1);
    s.unregisterFlushHandler('owned');
    expect(calls).toEqual([
        ['flush', 'owned', false],
        ['flush', 'owned', true],
        ['emit', 'owned', { type: 'chunk', content: 'x' }],
        ['emit', 'owned', { type: 'suggestions', suggestions: ['a'] }],
        ['complete', 'owned', 'completed', '1ms'],
        ['approval', 'owned', { toolName: 'ask_user', toolCallId: 't1', outcome: 'allow' }],
        ['nested', 'owned', { type: 'tool-start', toolCallId: 'n1' }],
        ['finish', 'owned', -1, { status: 'completed', result: 'head' }],
        ['turnEnded', 'owned'],
    ]);
    expect((await s.getConversationTurns!('owned')).map(turn => turn.role)).toEqual(['user']);

    // A user turn of an owned chat is still Node's, as is every other chat.
    await s.appendConversationTurn('owned', index => ({ role: 'user', content: 'more', timestamp: new Date(0), turnIndex: index, timeline: [] }), { filterStreaming: true });
    await s.upsertStreamingTurn('other', 'theirs', true, []);
    s.emitProcessOutput('other', 'z');
    expect((await s.getConversationTurns!('owned')).map(turn => turn.content)).toEqual(['hi', 'more']);
    expect((await s.getConversationTurns!('other')).map(turn => turn.content)).toEqual(['hi', 'theirs']);
    expect(heard.at(-1)).toEqual(['other', { type: 'chunk', content: 'z' }]);
});
