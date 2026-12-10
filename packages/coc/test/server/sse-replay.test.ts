/**
 * Tests that the SSE handler replays persisted conversationTurns as a
 * conversation-snapshot event when a client connects, before streaming
 * any live output.
 */

import { parseSSEFrames } from '../helpers/sse-test-utils';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ConversationTurn, ProcessOutputEvent } from '@plusplusoneplusplus/forge';
import { handleProcessStream } from '@plusplusoneplusplus/coc-server';
import { createMockProcessStore, createProcessFixture } from '../helpers/mock-process-store';
import type { MockProcessStore } from '../helpers/mock-process-store';

// ============================================================================
// Helpers
// ============================================================================

/** Create a mock IncomingMessage (just needs 'on' for close handler). */
function createMockReq(): IncomingMessage {
    const emitter = new PassThrough();
    return emitter as unknown as IncomingMessage;
}

/** Create a mock ServerResponse that captures written data. */
function createMockRes(): ServerResponse & { _chunks: string[]; _ended: boolean; _statusCode: number } {
    const chunks: string[] = [];
    let ended = false;
    let statusCode = 200;

    const res = {
        _chunks: chunks,
        _ended: ended,
        _statusCode: statusCode,
        writeHead: vi.fn((code: number) => { statusCode = code; res._statusCode = code; }),
        flushHeaders: vi.fn(),
        write: vi.fn((chunk: string) => { chunks.push(chunk); }),
        end: vi.fn((body?: string) => {
            if (body) { chunks.push(body); }
            ended = true;
            res._ended = true;
        }),
    };

    return res as unknown as ServerResponse & { _chunks: string[]; _ended: boolean; _statusCode: number };
}

function makeTurn(role: 'user' | 'assistant', content: string, turnIndex: number, streaming?: boolean): ConversationTurn {
    return {
        role,
        content,
        timestamp: new Date('2026-01-01T00:00:00Z'),
        turnIndex,
        ...(streaming !== undefined ? { streaming } : {}),
        timeline: [],
    };
}

// ============================================================================
// Tests
// ============================================================================

describe('SSE replay', () => {
    let store: MockProcessStore;

    beforeEach(() => {
        store = createMockProcessStore();
    });

    it('replays the current binding and running attribution without rewriting persisted history', async () => {
        const binding = { provider: 'copilot', sessionId: 'new-session', segmentId: 'new', firstTurnIndex: 2 };
        const history = { ...makeTurn('assistant', 'old', 1), provider: 'codex', segmentId: 'old' };
        const proc = createProcessFixture({
            id: 'switched', status: 'running', metadata: { provider: 'codex' },
            activeProviderSession: binding,
            conversationTurns: [history, { ...makeTurn('user', 'switch', 2), provider: 'copilot' },
                makeTurn('assistant', 'partial', 3, true)],
            pendingMessages: [{ id: 'later', content: 'later', provider: 'claude', createdAt: new Date().toISOString() }],
        });
        store.processes.set(proc.id, proc);
        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req, res, proc.id, store);
        const snapshot = parseSSEFrames(res._chunks)[0].data as any;
        expect(snapshot.activeProviderSession).toEqual(binding);
        expect(snapshot.runningTurn).toEqual({ provider: 'copilot', segmentId: 'new', turnIndex: 3 });
        expect(snapshot.turns[0]).toMatchObject({ provider: 'codex', segmentId: 'old' });
        expect(snapshot.turns[2].provider).toBeUndefined();
        expect(proc.conversationTurns![2].provider).toBeUndefined();
        req.emit('close');
    });

    it('does not attribute a pending switch to the outgoing session before session creation', async () => {
        const proc = createProcessFixture({
            id: 'switching', status: 'running', metadata: { provider: 'codex' },
            activeProviderSession: { provider: 'codex', sessionId: 'outgoing', segmentId: 'old', firstTurnIndex: 0 },
            conversationTurns: [{ ...makeTurn('user', 'switch', 2), provider: 'copilot' }],
        });
        store.processes.set(proc.id, proc);
        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req, res, proc.id, store);
        const snapshot = parseSSEFrames(res._chunks)[0].data as any;
        expect(snapshot.activeProviderSession.provider).toBe('codex');
        expect(snapshot.runningTurn).toEqual({ provider: 'copilot', turnIndex: 3 });
        req.emit('close');
    });

    it('relays provider sessions without consulting the store on token events', async () => {
        let output: ((event: ProcessOutputEvent) => void) | undefined;
        store.onProcessOutput = vi.fn((_id, callback) => { output = callback; return vi.fn(); });
        const proc = createProcessFixture({ id: 'live-binding', status: 'running', conversationTurns: [makeTurn('user', 'next', 2)] });
        store.processes.set(proc.id, proc);
        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req, res, proc.id, store);
        const reads = store.getProcess.mock.calls.length;
        const binding = { provider: 'copilot', segmentId: 'new', firstTurnIndex: 2, sessionId: 'new-session' };
        output!({ type: 'provider-session', activeProviderSession: binding, turnIndex: 3 });
        output!({ type: 'chunk', content: 'response' });
        expect(parseSSEFrames(res._chunks).find(frame => frame.event === 'provider-session')?.data)
            .toEqual({ activeProviderSession: binding, turnIndex: 3 });
        expect(store.getProcess).toHaveBeenCalledTimes(reads);
        req.emit('close');
    });

    // Test 1: Replay full conversation as snapshot for completed process
    it('replays conversation as a snapshot for a completed process', async () => {
        const turns = [
            makeTurn('user', 'Hello', 0),
            makeTurn('assistant', 'Hi there!', 1),
            makeTurn('user', 'Explain X', 2),
            makeTurn('assistant', 'X is ...', 3),
        ];
        const proc = createProcessFixture({
            id: 'p1',
            status: 'completed',
            result: 'done result',
            conversationTurns: turns,
        });
        store.processes.set(proc.id, proc);

        const req = createMockReq();
        const res = createMockRes();

        await handleProcessStream(req, res, 'p1', store);

        const frames = parseSSEFrames(res._chunks);
        const snapshotFrames = frames.filter(f => f.event === 'conversation-snapshot');
        const statusFrames = frames.filter(f => f.event === 'status');
        const doneFrames = frames.filter(f => f.event === 'done');

        expect(snapshotFrames).toHaveLength(1);
        const snapshot = snapshotFrames[0].data as any;
        expect(snapshot.turns).toHaveLength(4);
        expect(snapshot.turns[0].role).toBe('user');
        expect(snapshot.turns[1].role).toBe('assistant');
        expect(snapshot.turns[1].content).toBe('Hi there!');
        expect(snapshot.turns[3].content).toBe('X is ...');

        expect(statusFrames).toHaveLength(1);
        expect((statusFrames[0].data as any).status).toBe('completed');
        expect((statusFrames[0].data as any).result).toBe('done result');
        expect(doneFrames).toHaveLength(1);
        expect(res._ended).toBe(true);
    });

    // Test 2: Replay snapshot + live chunks for running process
    it('replays snapshot then streams live chunks for a running process', async () => {
        let outputCallback: ((event: ProcessOutputEvent) => void) | undefined;
        store.onProcessOutput = vi.fn((id: string, cb: (event: ProcessOutputEvent) => void) => {
            outputCallback = cb;
            return () => { outputCallback = undefined; };
        });

        const proc = createProcessFixture({
            id: 'p2',
            status: 'running',
            conversationTurns: [
                makeTurn('assistant', 'First complete reply', 0),
                makeTurn('assistant', 'Partial...', 1, true),
            ],
        });
        store.processes.set(proc.id, proc);

        const req = createMockReq();
        const res = createMockRes();

        await handleProcessStream(req, res, 'p2', store);

        // Snapshot should be written immediately
        const replayFrames = parseSSEFrames(res._chunks);
        const snapshots = replayFrames.filter(f => f.event === 'conversation-snapshot');
        expect(snapshots).toHaveLength(1);
        expect((snapshots[0].data as any).turns).toHaveLength(2);

        // Simulate live chunks arriving
        expect(outputCallback).toBeDefined();
        outputCallback!({ type: 'chunk', content: ' more content' });

        const allFrames = parseSSEFrames(res._chunks);
        const allChunks = allFrames.filter(f => f.event === 'chunk');
        expect(allChunks).toHaveLength(1);
        expect((allChunks[0].data as any).content).toBe(' more content');

        expect(res._ended).toBe(false);
    });

    // Test 3: Connect to process with no conversationTurns
    it('streams only live chunks when conversationTurns is undefined', async () => {
        let outputCallback: ((event: ProcessOutputEvent) => void) | undefined;
        store.onProcessOutput = vi.fn((_id: string, cb: (event: ProcessOutputEvent) => void) => {
            outputCallback = cb;
            return () => { outputCallback = undefined; };
        });

        const proc = createProcessFixture({
            id: 'p3',
            status: 'running',
        });
        store.processes.set(proc.id, proc);

        const req = createMockReq();
        const res = createMockRes();

        await handleProcessStream(req, res, 'p3', store);

        const beforeFrames = parseSSEFrames(res._chunks);
        const emptySnapshots = beforeFrames.filter(f => f.event === 'conversation-snapshot');
        expect(emptySnapshots.map(f => (f.data as any).turns)).toEqual([[]]);

        outputCallback!({ type: 'chunk', content: 'live data' });

        const afterFrames = parseSSEFrames(res._chunks);
        const chunks = afterFrames.filter(f => f.event === 'chunk');
        expect(chunks).toHaveLength(1);
        expect((chunks[0].data as any).content).toBe('live data');
    });

    // Test 4: Reconnect during streaming — both connections see full snapshot
    it('replays full snapshot on each new SSE connection', async () => {
        const turns: ConversationTurn[] = [
            makeTurn('user', 'Question', 0),
            makeTurn('assistant', 'Answer part 1', 1),
            makeTurn('assistant', 'Answer part 2', 2),
        ];

        store.onProcessOutput = vi.fn(() => () => {});
        const proc = createProcessFixture({ id: 'p4', status: 'running', conversationTurns: turns });
        store.processes.set(proc.id, proc);

        const req1 = createMockReq();
        const res1 = createMockRes();
        await handleProcessStream(req1, res1, 'p4', store);

        const snapshots1 = parseSSEFrames(res1._chunks).filter(f => f.event === 'conversation-snapshot');
        expect(snapshots1).toHaveLength(1);
        expect((snapshots1[0].data as any).turns).toHaveLength(3);

        const req2 = createMockReq();
        const res2 = createMockRes();
        await handleProcessStream(req2, res2, 'p4', store);

        const snapshots2 = parseSSEFrames(res2._chunks).filter(f => f.event === 'conversation-snapshot');
        expect(snapshots2).toHaveLength(1);
        expect((snapshots2[0].data as any).turns).toHaveLength(3);
    });

    // Test 5: Empty conversationTurns array
    it('sends an empty snapshot, status and done when conversationTurns is empty', async () => {
        const proc = createProcessFixture({
            id: 'p5',
            status: 'completed',
            result: 'final',
            conversationTurns: [],
        });
        store.processes.set(proc.id, proc);

        const req = createMockReq();
        const res = createMockRes();

        await handleProcessStream(req, res, 'p5', store);

        const frames = parseSSEFrames(res._chunks);
        const snapshots = frames.filter(f => f.event === 'conversation-snapshot');
        expect(snapshots.map(f => (f.data as any).turns)).toEqual([[]]);
        expect(frames.filter(f => f.event === 'chunk')).toHaveLength(0);
        expect(frames.filter(f => f.event === 'status')).toHaveLength(1);
        expect(frames.filter(f => f.event === 'done')).toHaveLength(1);
        expect(res._ended).toBe(true);
    });

    // Test 6: Only user turns — snapshot includes them
    it('includes user turns in snapshot', async () => {
        const proc = createProcessFixture({
            id: 'p6',
            status: 'completed',
            conversationTurns: [
                makeTurn('user', 'Hello', 0),
                makeTurn('user', 'Follow up', 1),
            ],
        });
        store.processes.set(proc.id, proc);

        const req = createMockReq();
        const res = createMockRes();

        await handleProcessStream(req, res, 'p6', store);

        const frames = parseSSEFrames(res._chunks);
        const snapshots = frames.filter(f => f.event === 'conversation-snapshot');
        expect(snapshots).toHaveLength(1);
        expect((snapshots[0].data as any).turns).toHaveLength(2);
        expect(res._ended).toBe(true);
    });

    // Test 7b: requestFlush is called for running processes
    it('calls requestFlush before snapshot for running processes', async () => {
        const initialTurns = [makeTurn('assistant', 'initial', 0)];
        const flushedTurns = [
            makeTurn('assistant', 'initial', 0),
            makeTurn('assistant', 'buffered content', 1),
        ];

        const process = createProcessFixture({
            id: 'p7b',
            status: 'running',
            conversationTurns: initialTurns,
        });
        store.processes.set('p7b', process);

        store.requestFlush = vi.fn(async (id: string) => {
            const p = store.processes.get(id);
            if (p) {
                store.processes.set(id, { ...p, conversationTurns: flushedTurns });
            }
        });
        store.onProcessOutput = vi.fn(() => () => {});

        const req = createMockReq();
        const res = createMockRes();

        await handleProcessStream(req as any, res as any, 'p7b', store);

        expect(store.requestFlush).toHaveBeenCalledWith('p7b');

        const frames = parseSSEFrames(res._chunks);
        const snapshots = frames.filter(f => f.event === 'conversation-snapshot');
        expect(snapshots).toHaveLength(1);
        expect((snapshots[0].data as any).turns).toHaveLength(2);
        expect((snapshots[0].data as any).turns[1].content).toBe('buffered content');
    });

    // Test 8b: requestFlush is NOT called for completed processes
    it('does not call requestFlush for completed processes', async () => {
        const process = createProcessFixture({
            id: 'p8b',
            status: 'completed',
            conversationTurns: [makeTurn('assistant', 'done', 0)],
        });
        store.processes.set('p8b', process);

        store.requestFlush = vi.fn(async () => {});

        const req = createMockReq();
        const res = createMockRes();

        await handleProcessStream(req as any, res as any, 'p8b', store);

        expect(store.requestFlush).not.toHaveBeenCalled();
    });

    // Test 9b: Snapshot preserves turn structure (multi-turn conversation)
    it('snapshot preserves complete turn structure across reconnect', async () => {
        const turns: ConversationTurn[] = [
            makeTurn('user', 'Q1', 0),
            makeTurn('assistant', 'A1', 1),
            makeTurn('user', 'Q2', 2),
            makeTurn('assistant', 'A2', 3),
            makeTurn('user', 'Q3', 4),
            makeTurn('assistant', 'A3 partial...', 5, true),
        ];

        store.onProcessOutput = vi.fn(() => () => {});
        const process = createProcessFixture({ id: 'p9b', status: 'running', conversationTurns: turns });
        store.processes.set('p9b', process);

        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req as any, res as any, 'p9b', store);

        const snapshots = parseSSEFrames(res._chunks).filter(f => f.event === 'conversation-snapshot');
        expect(snapshots).toHaveLength(1);
        const snapshotTurns = (snapshots[0].data as any).turns;
        expect(snapshotTurns).toHaveLength(6);
        expect(snapshotTurns.map((t: any) => t.role)).toEqual([
            'user', 'assistant', 'user', 'assistant', 'user', 'assistant',
        ]);
        expect(snapshotTurns[5].streaming).toBe(true);
    });

    it('replays pending ask-user after the conversation snapshot for running processes', async () => {
        store.onProcessOutput = vi.fn(() => () => {});
        const pendingAskUser = [{
            batchId: 'batch-1',
            questionId: 'ask-1',
            question: 'Which option?',
            type: 'select' as const,
            options: [{ value: 'a', label: 'Option A' }],
            defaultValue: 'a',
            turnIndex: 1,
            index: 0,
            batchSize: 1,
        }];
        const process = createProcessFixture({
            id: 'p-ask-running',
            status: 'running',
            conversationTurns: [makeTurn('user', 'Plan this', 0)],
            pendingAskUser,
        });
        store.processes.set(process.id, process);

        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req as any, res as any, process.id, store);

        const frames = parseSSEFrames(res._chunks);
        expect(frames.map(f => f.event).slice(0, 2)).toEqual(['conversation-snapshot', 'ask-user']);
        expect(frames.find(f => f.event === 'ask-user')!.data).toEqual(pendingAskUser[0]);
    });

    it('replays pending ask-user for terminal processes (completed) before status+done', async () => {
        const pendingAskUser = [{
            batchId: 'batch-done',
            questionId: 'ask-done',
            question: 'Old question',
            type: 'text' as const,
            turnIndex: 1,
            index: 0,
            batchSize: 1,
        }];
        const process = createProcessFixture({
            id: 'p-ask-done',
            status: 'completed',
            conversationTurns: [makeTurn('assistant', 'Done', 0)],
            pendingAskUser,
        });
        store.processes.set(process.id, process);

        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req as any, res as any, process.id, store);

        const frames = parseSSEFrames(res._chunks);
        const askFrames = frames.filter(f => f.event === 'ask-user');
        expect(askFrames).toHaveLength(1);
        expect(askFrames[0].data).toEqual(pendingAskUser[0]);
        // status + done still arrive after the ask-user replay so the stream closes cleanly
        expect(frames.filter(f => f.event === 'status')).toHaveLength(1);
        expect(frames.filter(f => f.event === 'done')).toHaveLength(1);
        const askIdx = frames.findIndex(f => f.event === 'ask-user');
        const statusIdx = frames.findIndex(f => f.event === 'status');
        const doneIdx = frames.findIndex(f => f.event === 'done');
        expect(askIdx).toBeLessThan(statusIdx);
        expect(statusIdx).toBeLessThan(doneIdx);
    });

    it('replays pending ask-user for cancelled processes', async () => {
        const pendingAskUser = [{
            batchId: 'batch-cancel',
            questionId: 'ask-cancel',
            question: 'Pick one',
            type: 'select' as const,
            options: [{ value: 'a', label: 'A' }],
            turnIndex: 2,
            index: 0,
            batchSize: 1,
        }];
        const process = createProcessFixture({
            id: 'p-ask-cancelled',
            status: 'cancelled',
            conversationTurns: [makeTurn('assistant', 'Stopped', 0)],
            pendingAskUser,
        });
        store.processes.set(process.id, process);

        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req as any, res as any, process.id, store);

        const frames = parseSSEFrames(res._chunks);
        expect(frames.filter(f => f.event === 'ask-user')).toHaveLength(1);
        expect(frames.filter(f => f.event === 'status')).toHaveLength(1);
        expect(frames.filter(f => f.event === 'done')).toHaveLength(1);
    });

    it('does not replay ask-user when terminal process has no pendingAskUser', async () => {
        const process = createProcessFixture({
            id: 'p-no-ask-done',
            status: 'completed',
            conversationTurns: [makeTurn('assistant', 'Done', 0)],
        });
        store.processes.set(process.id, process);

        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req as any, res as any, process.id, store);

        const frames = parseSSEFrames(res._chunks);
        expect(frames.filter(f => f.event === 'ask-user')).toHaveLength(0);
        expect(frames.filter(f => f.event === 'status')).toHaveLength(1);
        expect(frames.filter(f => f.event === 'done')).toHaveLength(1);
    });

    // Test 10b: Suggestions event is forwarded to SSE stream
    it('forwards suggestions event to SSE stream', async () => {
        let outputCallback: ((event: ProcessOutputEvent) => void) | undefined;
        store.onProcessOutput = vi.fn((_id: string, cb: (event: ProcessOutputEvent) => void) => {
            outputCallback = cb;
            return () => { outputCallback = undefined; };
        });

        const process = createProcessFixture({
            id: 'p10b',
            status: 'running',
            conversationTurns: [makeTurn('user', 'Hello', 0)],
        });
        store.processes.set('p10b', process);

        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req as any, res as any, 'p10b', store);
        await vi.waitFor(() => expect(store.onProcessOutput).toHaveBeenCalled());

        outputCallback!({
            type: 'suggestions',
            suggestions: ['Try this', 'Or that'],
            turnIndex: 2,
        } as any);

        const frames = parseSSEFrames(res._chunks);
        const suggFrames = frames.filter(f => f.event === 'suggestions');
        expect(suggFrames).toHaveLength(1);
        expect((suggFrames[0].data as any).suggestions).toEqual(['Try this', 'Or that']);
        expect((suggFrames[0].data as any).turnIndex).toBe(2);
    });

    // Test 7: No writes after disconnect
    it('stops writing chunks to response after client disconnects', async () => {
        let outputCallback: ((e: ProcessOutputEvent) => void) | undefined;
        store.onProcessOutput = vi.fn((_id, cb) => {
            outputCallback = cb;
            return () => { outputCallback = undefined; };
        });
        const process = createProcessFixture({ id: 'p-disc', status: 'running', conversationTurns: [] });
        store.processes.set('p-disc', process);

        const req = createMockReq();
        const res = createMockRes();
        handleProcessStream(req as any, res as any, 'p-disc', store);
        await vi.waitFor(() => expect(store.onProcessOutput).toHaveBeenCalled());

        // First chunk arrives before disconnect
        outputCallback!({ type: 'chunk', content: 'before-close' });
        // Client disconnects
        (req as any).emit('close');
        // Second chunk arrives after disconnect — must NOT be written
        outputCallback?.({ type: 'chunk', content: 'after-close' });

        const frames = parseSSEFrames(res._chunks);
        const chunkFrames = frames.filter(f => f.event === 'chunk');
        expect(chunkFrames).toHaveLength(1);
        expect((chunkFrames[0].data as any).content).toBe('before-close');
    });

    // Test 9: 404 for unknown process
    it('returns 404 when the process does not exist in the store', async () => {
        const req = createMockReq();
        const res = createMockRes();

        await handleProcessStream(req as any, res as any, 'nonexistent-id', store);

        expect(res._statusCode).toBe(404);
        expect(res._ended).toBe(true);
        // Must not emit any SSE frames (no conversation-snapshot, no status, no done)
        const frames = parseSSEFrames(res._chunks);
        expect(frames).toHaveLength(0);
    });

    // Test 8: Unsubscribe is called on disconnect
    it('calls the store unsubscribe function when client disconnects', async () => {
        const unsubscribe = vi.fn();
        store.onProcessOutput = vi.fn((_id, _cb) => unsubscribe);
        const process = createProcessFixture({ id: 'p-unsub', status: 'running', conversationTurns: [] });
        store.processes.set('p-unsub', process);

        const req = createMockReq();
        const res = createMockRes();
        handleProcessStream(req as any, res as any, 'p-unsub', store);
        await vi.waitFor(() => expect(store.onProcessOutput).toHaveBeenCalled());

        (req as any).emit('close');
        expect(unsubscribe).toHaveBeenCalledTimes(1);
    });
});
