/**
 * Verifies that:
 *   - emitWarmStatus emits a `warm-status` ProcessOutputEvent through the store;
 *   - handleProcessStream relays a `warm-status` output event to the SPA as a
 *     `warm_status` SSE frame carrying `{ status }` (AC-01);
 *   - handleProcessStream registers/unregisters warm-status interest with the
 *     WarmStatusBridge over the life of the stream.
 */

import { parseSSEFrames } from '../helpers/sse-test-utils';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ProcessOutputEvent, ProcessStore } from '@plusplusoneplusplus/forge';
import { emitWarmStatus } from '../../src/server/streaming/sse-handler';
import { handleProcessStream } from '../helpers/sse-chat-stream';
import type { WarmStatusBridge } from '../../src/server/streaming/warm-status-bridge';
import { createMockProcessStore, createProcessFixture } from './helpers/mock-process-store';
import type { MockProcessStore } from './helpers/mock-process-store';

// ============================================================================
// Helpers
// ============================================================================

function createMockReq(): IncomingMessage {
    const emitter = new PassThrough();
    return emitter as unknown as IncomingMessage;
}

function createMockRes(): ServerResponse & { _chunks: string[]; _ended: boolean } {
    const chunks: string[] = [];
    let ended = false;
    const res = {
        _chunks: chunks,
        _ended: ended,
        writeHead: vi.fn(),
        flushHeaders: vi.fn(),
        write: vi.fn((chunk: string) => { chunks.push(chunk); }),
        end: vi.fn((body?: string) => { if (body) { chunks.push(body); } ended = true; res._ended = true; }),
    };
    return res as unknown as ServerResponse & { _chunks: string[]; _ended: boolean };
}

/**
 * A no-op bridge that records register/unregister so wiring can be asserted, and
 * returns a fixed current status from getCurrentStatus so the warm-only stream's
 * initial snapshot can be driven (AC-02). Defaults to `cold`.
 */
function createSpyBridge(currentStatus: 'cold' | 'warming' | 'warm' | 'active' = 'cold') {
    const unregister = vi.fn();
    const register = vi.fn(() => unregister);
    const getCurrentStatus = vi.fn((_provider: string, _processId: string, _workingDirectory?: string) => currentStatus);
    return { register, unregister, getCurrentStatus } as unknown as WarmStatusBridge & {
        register: ReturnType<typeof vi.fn>;
        unregister: ReturnType<typeof vi.fn>;
        getCurrentStatus: ReturnType<typeof vi.fn>;
    };
}

// ============================================================================
// emitWarmStatus helper
// ============================================================================

describe('emitWarmStatus', () => {
    function createEmitOnlyStore(): Pick<ProcessStore, 'emitProcessEvent'> {
        return { emitProcessEvent: vi.fn() };
    }

    it('emits a warm-status event with the given status', () => {
        const store = createEmitOnlyStore();
        emitWarmStatus(store as any, 'proc-1', 'warming');
        expect(store.emitProcessEvent).toHaveBeenCalledTimes(1);
        expect(store.emitProcessEvent).toHaveBeenCalledWith('proc-1', { type: 'warm-status', warmStatus: 'warming' });
    });
});

// ============================================================================
// handleProcessStream relay
// ============================================================================

describe('SSE warm_status relay', () => {
    let store: MockProcessStore;
    let outputCallback: ((event: ProcessOutputEvent) => void) | undefined;

    beforeEach(() => {
        store = createMockProcessStore();
        outputCallback = undefined;
        store.onProcessOutput = vi.fn((_id: string, cb: (event: ProcessOutputEvent) => void) => {
            outputCallback = cb;
            return () => { outputCallback = undefined; };
        });
    });

    it('relays a warm-status output event to a warm_status SSE frame with { status }', async () => {
        const proc = createProcessFixture({ id: 'p-warm-1', status: 'running' });
        store.processes.set(proc.id, proc);

        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req, res, 'p-warm-1', store, createSpyBridge());
        expect(outputCallback).toBeDefined();

        outputCallback!({ type: 'warm-status', warmStatus: 'warm' } as unknown as ProcessOutputEvent);

        const frames = parseSSEFrames(res._chunks).filter(f => f.event === 'warm_status');
        expect(frames).toHaveLength(1);
        expect(frames[0].data).toEqual({ status: 'warm' });
    });

    it('relays each lifecycle status verbatim', async () => {
        const proc = createProcessFixture({ id: 'p-warm-2', status: 'running' });
        store.processes.set(proc.id, proc);

        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req, res, 'p-warm-2', store, createSpyBridge());

        for (const status of ['warming', 'active', 'warm', 'cold'] as const) {
            outputCallback!({ type: 'warm-status', warmStatus: status } as unknown as ProcessOutputEvent);
        }

        const statuses = parseSSEFrames(res._chunks)
            .filter(f => f.event === 'warm_status')
            .map(f => (f.data as { status: string }).status);
        expect(statuses).toEqual(['warming', 'active', 'warm', 'cold']);
    });

    it('ignores a warm-status event with no status', async () => {
        const proc = createProcessFixture({ id: 'p-warm-3', status: 'running' });
        store.processes.set(proc.id, proc);

        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req, res, 'p-warm-3', store, createSpyBridge());

        outputCallback!({ type: 'warm-status' } as unknown as ProcessOutputEvent);

        const frames = parseSSEFrames(res._chunks).filter(f => f.event === 'warm_status');
        expect(frames).toHaveLength(0);
    });

    it('does not interfere with other relayed events', async () => {
        const proc = createProcessFixture({ id: 'p-warm-4', status: 'running' });
        store.processes.set(proc.id, proc);

        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req, res, 'p-warm-4', store, createSpyBridge());

        outputCallback!({ type: 'chunk', content: 'hi' });
        outputCallback!({ type: 'warm-status', warmStatus: 'warm' } as unknown as ProcessOutputEvent);
        outputCallback!({ type: 'complete', status: 'completed', duration: '1s' });

        const eventNames = parseSSEFrames(res._chunks).map(f => f.event);
        expect(eventNames).toContain('chunk');
        expect(eventNames).toContain('warm_status');
        expect(eventNames).toContain('status');
        expect(eventNames).toContain('done');
    });
});

// ============================================================================
// handleProcessStream ↔ WarmStatusBridge wiring
// ============================================================================

describe('handleProcessStream warm-interest wiring', () => {
    let store: MockProcessStore;
    let outputCallback: ((event: ProcessOutputEvent) => void) | undefined;

    beforeEach(() => {
        store = createMockProcessStore();
        outputCallback = undefined;
        store.onProcessOutput = vi.fn((_id: string, cb: (event: ProcessOutputEvent) => void) => {
            outputCallback = cb;
            return () => { outputCallback = undefined; };
        });
    });

    it('registers interest with the bridge using the process provider + cwd', async () => {
        const proc = createProcessFixture({
            id: 'p-reg-1',
            status: 'running',
            workingDirectory: '/repo',
            metadata: { provider: 'codex' } as any,
        });
        store.processes.set(proc.id, proc);

        const bridge = createSpyBridge();
        await handleProcessStream(createMockReq(), createMockRes(), 'p-reg-1', store, bridge);

        expect(bridge.register).toHaveBeenCalledTimes(1);
        expect(bridge.register).toHaveBeenCalledWith({
            store,
            processId: 'p-reg-1',
            provider: 'codex',
            workingDirectory: '/repo',
        });
    });

    it('registers the in-flight provider from the latest accepted user turn', async () => {
        const proc = createProcessFixture({
            id: 'p-reg-switch',
            status: 'running',
            workingDirectory: '/repo',
            metadata: { provider: 'copilot' } as any,
            activeProviderSession: {
                provider: 'copilot',
                sessionId: 'copilot-session',
                segmentId: 'segment-a',
                firstTurnIndex: 0,
            },
            conversationTurns: [
                {
                    role: 'user',
                    content: 'switch',
                    timestamp: new Date(),
                    turnIndex: 2,
                    timeline: [],
                    provider: 'codex',
                },
            ],
        });
        store.processes.set(proc.id, proc);

        const bridge = createSpyBridge();
        await handleProcessStream(createMockReq(), createMockRes(), proc.id, store, bridge);

        expect(bridge.register).toHaveBeenCalledWith(expect.objectContaining({
            processId: proc.id,
            provider: 'codex',
        }));
    });

    it('scopes a warm-only stream to its requested provider', async () => {
        const proc = createProcessFixture({
            id: 'p-reg-pending',
            status: 'completed',
            workingDirectory: '/repo',
            metadata: { provider: 'copilot' } as any,
        });
        store.processes.set(proc.id, proc);
        const req = createMockReq();
        req.url = `/api/processes/${proc.id}/stream?warm=1&provider=codex`;
        const res = createMockRes();
        const bridge = createSpyBridge();

        await handleProcessStream(req, res, proc.id, store, bridge);

        expect(bridge.register).toHaveBeenCalledWith(expect.objectContaining({ provider: 'codex' }));
        outputCallback!({ type: 'warm-status', warmStatus: 'warm', provider: 'copilot' } as unknown as ProcessOutputEvent);
        outputCallback!({ type: 'warm-status', warmStatus: 'active', provider: 'codex' } as unknown as ProcessOutputEvent);
        const statuses = parseSSEFrames(res._chunks)
            .filter(frame => frame.event === 'warm_status')
            .map(frame => (frame.data as { status: string }).status);
        expect(statuses).toEqual(['cold', 'active']);
    });

    it('defaults an unknown/absent provider to copilot', async () => {
        const proc = createProcessFixture({ id: 'p-reg-2', status: 'running', workingDirectory: '/repo' });
        store.processes.set(proc.id, proc);

        const bridge = createSpyBridge();
        await handleProcessStream(createMockReq(), createMockRes(), 'p-reg-2', store, bridge);

        expect(bridge.register).toHaveBeenCalledWith(expect.objectContaining({ provider: 'copilot' }));
    });

    it('unregisters interest when the client disconnects', async () => {
        const proc = createProcessFixture({ id: 'p-reg-3', status: 'running' });
        store.processes.set(proc.id, proc);

        const bridge = createSpyBridge();
        const req = createMockReq();
        await handleProcessStream(req, createMockRes(), 'p-reg-3', store, bridge);

        expect(bridge.unregister).not.toHaveBeenCalled();
        (req as unknown as PassThrough).emit('close');
        expect(bridge.unregister).toHaveBeenCalledTimes(1);
    });

    it('does not register interest for an already-completed process (one-shot stream)', async () => {
        const proc = createProcessFixture({ id: 'p-reg-4', status: 'completed' });
        store.processes.set(proc.id, proc);

        const bridge = createSpyBridge();
        await handleProcessStream(createMockReq(), createMockRes(), 'p-reg-4', store, bridge);

        expect(bridge.register).not.toHaveBeenCalled();
    });
});

// ============================================================================
// Warm-only stream mode (?warm=1)
// ============================================================================

describe('handleProcessStream warm-only mode (?warm=1)', () => {
    let store: MockProcessStore;
    let outputCallback: ((event: ProcessOutputEvent) => void) | undefined;

    beforeEach(() => {
        store = createMockProcessStore();
        outputCallback = undefined;
        store.onProcessOutput = vi.fn((_id: string, cb: (event: ProcessOutputEvent) => void) => {
            outputCallback = cb;
            return () => { outputCallback = undefined; };
        });
    });

    /** A request carrying the `?warm=1` query flag. */
    function warmReq(): IncomingMessage {
        const req = createMockReq();
        (req as unknown as { url: string }).url = '/api/processes/p/stream?warm=1';
        return req;
    }

    it('registers warm interest for a COMPLETED process and keeps the stream open', async () => {
        // The dominant warm case: a finished conversation whose client is still
        // parked warm. The one-shot stream closes here; the warm stream must not.
        const proc = createProcessFixture({
            id: 'p-warm-c',
            status: 'completed',
            workingDirectory: '/repo',
            metadata: { provider: 'copilot' } as any,
        });
        store.processes.set(proc.id, proc);

        const bridge = createSpyBridge();
        const res = createMockRes();
        await handleProcessStream(warmReq(), res, 'p-warm-c', store, bridge);

        expect(bridge.register).toHaveBeenCalledTimes(1);
        expect(bridge.register).toHaveBeenCalledWith(expect.objectContaining({
            processId: 'p-warm-c',
            provider: 'copilot',
            workingDirectory: '/repo',
        }));

        // No terminal status/done frame and the response stays open.
        const events = parseSSEFrames(res._chunks).map(f => f.event);
        expect(events).not.toContain('status');
        expect(events).not.toContain('done');
        expect(res._ended).toBe(false);
    });

    it('relays warm-status pushes and ignores every other output event', async () => {
        const proc = createProcessFixture({ id: 'p-warm-r', status: 'completed' });
        store.processes.set(proc.id, proc);

        const res = createMockRes();
        // Snapshot is cold (default) so the only `warm` frame is the transition.
        await handleProcessStream(warmReq(), res, 'p-warm-r', store, createSpyBridge());
        expect(outputCallback).toBeDefined();

        outputCallback!({ type: 'chunk', content: 'ignored' });
        outputCallback!({ type: 'warm-status', warmStatus: 'warm' } as unknown as ProcessOutputEvent);

        const frames = parseSSEFrames(res._chunks);
        expect(frames.filter(f => f.event === 'chunk')).toHaveLength(0);
        const warm = frames.filter(f => f.event === 'warm_status' && (f.data as { status: string }).status === 'warm');
        expect(warm).toHaveLength(1);
        expect(warm[0].data).toEqual({ status: 'warm' });
    });

    it('sends an initial warm_status snapshot of the current status on connect (AC-02)', async () => {
        // A completed chat whose client is already parked warm before the browser
        // subscribes: the snapshot must surface that state without a transition.
        const proc = createProcessFixture({
            id: 'p-warm-snap',
            status: 'completed',
            workingDirectory: '/repo',
            metadata: { provider: 'copilot' } as any,
        });
        store.processes.set(proc.id, proc);

        const bridge = createSpyBridge('warm');
        const res = createMockRes();
        await handleProcessStream(warmReq(), res, 'p-warm-snap', store, bridge);

        expect(bridge.getCurrentStatus).toHaveBeenCalledWith('copilot', 'p-warm-snap', '/repo');
        const warm = parseSSEFrames(res._chunks).filter(f => f.event === 'warm_status');
        expect(warm).toHaveLength(1);
        expect(warm[0].data).toEqual({ status: 'warm' });
    });

    it('streams future transitions after the initial snapshot', async () => {
        const proc = createProcessFixture({ id: 'p-warm-after', status: 'completed' });
        store.processes.set(proc.id, proc);

        const res = createMockRes();
        // Snapshot warming, then a transition to warm arrives.
        await handleProcessStream(warmReq(), res, 'p-warm-after', store, createSpyBridge('warming'));
        outputCallback!({ type: 'warm-status', warmStatus: 'warm' } as unknown as ProcessOutputEvent);

        const statuses = parseSSEFrames(res._chunks)
            .filter(f => f.event === 'warm_status')
            .map(f => (f.data as { status: string }).status);
        expect(statuses).toEqual(['warming', 'warm']);
    });

    it('sends an explicit cold snapshot for unsupported providers and keeps the stream open', async () => {
        const proc = createProcessFixture({
            id: 'p-warm-claude',
            status: 'completed',
            metadata: { provider: 'claude' } as any,
        });
        store.processes.set(proc.id, proc);

        const res = createMockRes();
        // Unsupported provider → bridge reports cold.
        await handleProcessStream(warmReq(), res, 'p-warm-claude', store, createSpyBridge('cold'));

        const warm = parseSSEFrames(res._chunks).filter(f => f.event === 'warm_status');
        expect(warm).toHaveLength(1);
        expect(warm[0].data).toEqual({ status: 'cold' });
        // Cold snapshot must not close the stream.
        const events = parseSSEFrames(res._chunks).map(f => f.event);
        expect(events).not.toContain('done');
        expect(res._ended).toBe(false);
    });

    it('subscribes to process output before reading the snapshot (no transition gap)', async () => {
        // The output subscription must be attached before the snapshot read so a
        // transition racing the connect cannot slip past an unattached listener.
        const proc = createProcessFixture({ id: 'p-warm-order', status: 'completed' });
        store.processes.set(proc.id, proc);

        const res = createMockRes();
        const bridge = createSpyBridge('warm');
        // getCurrentStatus is only invoked after onProcessOutput has captured cb.
        store.onProcessOutput = vi.fn((_id: string, cb: (event: ProcessOutputEvent) => void) => {
            expect(bridge.getCurrentStatus).not.toHaveBeenCalled();
            outputCallback = cb;
            return () => { outputCallback = undefined; };
        });

        await handleProcessStream(warmReq(), res, 'p-warm-order', store, bridge);
        expect(outputCallback).toBeDefined();
        expect(bridge.getCurrentStatus).toHaveBeenCalledTimes(1);
    });

    it('does not replay a conversation snapshot', async () => {
        const proc = createProcessFixture({
            id: 'p-warm-s',
            status: 'completed',
            conversationTurns: [{ role: 'user', content: 'hi' }] as any,
        });
        store.processes.set(proc.id, proc);

        const res = createMockRes();
        await handleProcessStream(warmReq(), res, 'p-warm-s', store, createSpyBridge());

        const events = parseSSEFrames(res._chunks).map(f => f.event);
        expect(events).not.toContain('conversation-snapshot');
    });

    it('sends an initial heartbeat so the client knows the stream is ready', async () => {
        const proc = createProcessFixture({ id: 'p-warm-h', status: 'completed' });
        store.processes.set(proc.id, proc);

        const res = createMockRes();
        await handleProcessStream(warmReq(), res, 'p-warm-h', store, createSpyBridge());

        const heartbeats = parseSSEFrames(res._chunks).filter(f => f.event === 'heartbeat');
        expect(heartbeats.length).toBeGreaterThanOrEqual(1);
    });

    it('unregisters interest and unsubscribes on client disconnect', async () => {
        const proc = createProcessFixture({ id: 'p-warm-d', status: 'completed' });
        store.processes.set(proc.id, proc);

        const unsubscribe = vi.fn();
        store.onProcessOutput = vi.fn(() => unsubscribe);
        const bridge = createSpyBridge();
        const req = warmReq();
        await handleProcessStream(req, createMockRes(), 'p-warm-d', store, bridge);

        expect(bridge.unregister).not.toHaveBeenCalled();
        (req as unknown as PassThrough).emit('close');
        expect(bridge.unregister).toHaveBeenCalledTimes(1);
        expect(unsubscribe).toHaveBeenCalledTimes(1);
    });
});
