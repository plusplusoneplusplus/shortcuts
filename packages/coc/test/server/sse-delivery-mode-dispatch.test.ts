import { parseSSEFrames } from '../helpers/sse-test-utils';
/**
 * Verifies that handleProcessStream correctly relays message-queued and
 * message-steering ProcessOutputEvents to SSE clients as named events.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ProcessOutputEvent } from '@plusplusoneplusplus/forge';
import { handleProcessStream } from '../helpers/sse-chat-stream';
import { createMockProcessStore, createProcessFixture } from './helpers/mock-process-store';
import type { MockProcessStore } from './helpers/mock-process-store';

// ============================================================================
// Helpers
// ============================================================================

function createMockReq(): IncomingMessage {
    return new PassThrough() as unknown as IncomingMessage;
}

function createMockRes(): ServerResponse & { _chunks: string[]; _ended: boolean } {
    const chunks: string[] = [];
    const res = {
        _chunks: chunks,
        _ended: false,
        writeHead: vi.fn(),
        flushHeaders: vi.fn(),
        write: vi.fn((chunk: string) => { chunks.push(chunk); }),
        end: vi.fn((body?: string) => {
            if (body) { chunks.push(body); }
            res._ended = true;
        }),
    };
    return res as unknown as ServerResponse & { _chunks: string[]; _ended: boolean };
}

// ============================================================================
// Tests
// ============================================================================

describe('SSE handler — message-queued / message-steering dispatch', () => {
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

    // -------------------------------------------------------------------------
    // message-queued dispatch
    // -------------------------------------------------------------------------

    it('relays message-queued (enqueue) as a named SSE event', async () => {
        const proc = createProcessFixture({ id: 'mq-1', status: 'running' });
        store.processes.set(proc.id, proc);

        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req, res, 'mq-1', store);

        outputCallback!({
            type: 'message-queued',
            turnIndex: 3,
            deliveryMode: 'enqueue',
            queuePosition: 1,
        } as ProcessOutputEvent);

        const frames = parseSSEFrames(res._chunks);
        const mq = frames.filter(f => f.event === 'message-queued');
        expect(mq).toHaveLength(1);
        expect(mq[0].data).toMatchObject({ turnIndex: 3, deliveryMode: 'enqueue', queuePosition: 1 });
    });

    // -------------------------------------------------------------------------
    // message-steering dispatch
    // -------------------------------------------------------------------------

    it('relays message-steering as a named SSE event', async () => {
        const proc = createProcessFixture({ id: 'ms-1', status: 'running' });
        store.processes.set(proc.id, proc);

        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req, res, 'ms-1', store);

        outputCallback!({
            type: 'message-steering',
            turnIndex: 5,
        } as ProcessOutputEvent);

        const frames = parseSSEFrames(res._chunks);
        const ms = frames.filter(f => f.event === 'message-steering');
        expect(ms).toHaveLength(1);
        expect(ms[0].data).toMatchObject({ turnIndex: 5 });
    });

    // -------------------------------------------------------------------------
    // Interaction with other events
    // -------------------------------------------------------------------------

    it('message-queued and message-steering coexist in the same stream', async () => {
        const proc = createProcessFixture({ id: 'both-1', status: 'running' });
        store.processes.set(proc.id, proc);

        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req, res, 'both-1', store);

        outputCallback!({
            type: 'message-queued',
            turnIndex: 4,
            deliveryMode: 'enqueue',
            queuePosition: 1,
        } as ProcessOutputEvent);
        outputCallback!({
            type: 'message-steering',
            turnIndex: 4,
        } as ProcessOutputEvent);
        outputCallback!({ type: 'complete', status: 'completed', duration: '1s' });

        const frames = parseSSEFrames(res._chunks);
        const eventNames = frames.map(f => f.event);
        expect(eventNames).toContain('message-queued');
        expect(eventNames).toContain('message-steering');
        expect(eventNames).toContain('done');
        // message-queued comes before message-steering
        expect(eventNames.indexOf('message-queued')).toBeLessThan(
            eventNames.indexOf('message-steering'),
        );
    });

    // -------------------------------------------------------------------------
    // optimisticId forwarding
    // -------------------------------------------------------------------------

    it('relays optimisticId in message-queued SSE payload when present', async () => {
        const proc = createProcessFixture({ id: 'opt-mq', status: 'running' });
        store.processes.set(proc.id, proc);

        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req, res, 'opt-mq', store);

        outputCallback!({
            type: 'message-queued',
            turnIndex: 1,
            deliveryMode: 'immediate',
            queuePosition: 0,
            optimisticId: 'opt-123',
        } as ProcessOutputEvent);

        const frames = parseSSEFrames(res._chunks);
        const mq = frames.find(f => f.event === 'message-queued');
        expect(mq).toBeDefined();
        expect((mq!.data as any).optimisticId).toBe('opt-123');
    });

    it('omits optimisticId from message-queued when not present in event', async () => {
        const proc = createProcessFixture({ id: 'no-opt-mq', status: 'running' });
        store.processes.set(proc.id, proc);

        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req, res, 'no-opt-mq', store);

        outputCallback!({
            type: 'message-queued',
            turnIndex: 2,
            deliveryMode: 'enqueue',
            queuePosition: 1,
        } as ProcessOutputEvent);

        const frames = parseSSEFrames(res._chunks);
        const mq = frames.find(f => f.event === 'message-queued');
        expect(mq).toBeDefined();
        expect((mq!.data as any)).not.toHaveProperty('optimisticId');
    });

    it('relays optimisticId in message-steering SSE payload when present', async () => {
        const proc = createProcessFixture({ id: 'opt-ms', status: 'running' });
        store.processes.set(proc.id, proc);

        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req, res, 'opt-ms', store);

        outputCallback!({
            type: 'message-steering',
            turnIndex: 3,
            optimisticId: 'opt-456',
        } as ProcessOutputEvent);

        const frames = parseSSEFrames(res._chunks);
        const ms = frames.find(f => f.event === 'message-steering');
        expect(ms).toBeDefined();
        expect((ms!.data as any).optimisticId).toBe('opt-456');
    });
});
