/**
 * Tests that the SSE handler relays large live tool results uncapped and
 * steering boundaries in order.
 */

import { parseSSEFrames } from '../helpers/sse-test-utils';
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
    const emitter = new PassThrough();
    return emitter as unknown as IncomingMessage;
}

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

// ============================================================================
// Tests
// ============================================================================

describe('SSE message-queued events', () => {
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

    it('relays a 4 MiB live shell result without a transport preview cap', async () => {
        const proc = createProcessFixture({ id: 'large-live-output', status: 'running' });
        store.processes.set(proc.id, proc);
        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req, res, proc.id, store);
        const result = 'x'.repeat(4 * 1024 * 1024 - 4) + 'END\n';
        outputCallback!({ type: 'tool-complete', turnIndex: 1, toolCallId: 'shell-output', toolName: 'shell', result });
        const frame = parseSSEFrames(res._chunks).find(frame => frame.event === 'tool-complete')!;
        expect(frame.data.result).toBe(result);
        req.emit('close');
    });

    it('relays authoritative steering boundaries and user turns after intervening chunks', async () => {
        const proc = createProcessFixture({ id: 'steering-live', status: 'running' });
        store.processes.set(proc.id, proc);
        const req = createMockReq();
        const res = createMockRes();
        await handleProcessStream(req, res, proc.id, store);
        const boundary = { steeringId: 'steer-id', contentOffset: 6, timelineIndex: 2, timestamp: new Date().toISOString() };
        const userTurn = { role: 'user' as const, turnIndex: 2, content: 'change direction',
            timestamp: new Date(), timeline: [], optimisticId: 'steer-id', steered: true };
        outputCallback!({ type: 'chunk', content: 'during provider acknowledgement' });
        outputCallback!({ type: 'message-steering', turnIndex: 2, optimisticId: 'steer-id', boundary, userTurn });
        const frame = parseSSEFrames(res._chunks).find(frame => frame.event === 'message-steering')!;
        expect(frame.data).toMatchObject({ turnIndex: 2, optimisticId: 'steer-id', boundary,
            userTurn: { content: 'change direction', steered: true } });
        req.emit('close');
    });
});
