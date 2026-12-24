/**
 * Covers: set/get logger injection and child loggers feeding the ring buffer.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import pino from 'pino';
import { Writable } from 'stream';
import { setServerLogger, getServerLogger } from '../../src/server/logging/server-logger';
import { clearLogBuffer, getLogHistory } from '../../src/server/logging/server-log-capture';
import { setLogger, getLogger, LogCategory, resetLogger } from '@plusplusoneplusplus/coc-core';
import { pinoAdapterForPipelineCore } from '../../src/pino-setup';

// ============================================================================
// Helper: in-memory log capture stream
// ============================================================================

function createCaptureStream(): { stream: Writable; lines: () => string[] } {
    const chunks: string[] = [];
    const stream = new Writable({
        write(chunk, _enc, cb) {
            chunks.push(chunk.toString());
            cb();
        },
    });
    return { stream, lines: () => chunks.flatMap(c => c.split('\n').filter(Boolean)) };
}

// Reset the module-level logger before each test by setting a fresh logger.
// We re-import via the same module reference so the singleton is shared.

// ============================================================================
// Tests
// ============================================================================

describe('setServerLogger / getServerLogger — injection', () => {
    it('returns the injected logger', () => {
        const { stream, lines } = createCaptureStream();
        const logger = pino({ level: 'info' }, stream);
        setServerLogger(logger);

        const returned = getServerLogger();
        returned.info({ x: 1 }, 'hello');

        const parsed = lines().map(l => JSON.parse(l));
        expect(parsed).toHaveLength(1);
        expect(parsed[0].msg).toBe('hello');
        expect(parsed[0].x).toBe(1);
    });

    it('replaces the previously injected logger', () => {
        const { stream: s1, lines: l1 } = createCaptureStream();
        const { stream: s2, lines: l2 } = createCaptureStream();

        setServerLogger(pino({ level: 'info' }, s1));
        getServerLogger().info('first');

        setServerLogger(pino({ level: 'info' }, s2));
        getServerLogger().info('second');

        expect(l1().some(l => l.includes('first'))).toBe(true);
        expect(l1().some(l => l.includes('second'))).toBe(false);
        expect(l2().some(l => l.includes('second'))).toBe(true);
    });
});

describe('wrapped logger child → ring buffer (session log regression)', () => {
    beforeEach(() => {
        clearLogBuffer();
    });

    it('ring buffer entries are filterable by sessionId', () => {
        const { stream } = createCaptureStream();
        setServerLogger(pino({ level: 'debug' }, stream));

        const wrapped = getServerLogger();
        const sess1 = wrapped.child({ component: 'ai-service', sessionId: 'sess-1' });
        const sess2 = wrapped.child({ component: 'ai-service', sessionId: 'sess-2' });
        wrapped.child({ component: 'http' }).info('unrelated log');

        sess1.info('message from session 1');
        sess2.info('message from session 2');

        const filtered = getLogHistory({ sessionId: 'sess-1' });
        expect(filtered).toHaveLength(1);
        expect(filtered[0].msg).toBe('message from session 1');
    });

    it('deeply nested child preserves sessionId through ring buffer', () => {
        const { stream } = createCaptureStream();
        setServerLogger(pino({ level: 'debug' }, stream));

        const deep = getServerLogger()
            .child({ component: 'ai-service' })
            .child({ sessionId: 'deep-sess' })
            .child({ requestId: 'req-42' });

        deep.warn('nested warning');

        const history = getLogHistory({ sessionId: 'deep-sess' });
        expect(history).toHaveLength(1);
        expect(history[0].level).toBe('warn');
        expect(history[0].sessionId).toBe('deep-sess');
        expect(history[0].component).toBe('ai-service');
    });
});

// ── Regression: forge getLogger() must flow through the capture ring buffer ──
// When serve.ts wires setLogger(pinoAdapterForPipelineCore(getServerLogger().child(...))),
// calls to getLogger().debug/info/warn/error must appear in the ring buffer so
// that MCP OAuth logs (LogCategory.MCP) are visible in the dashboard.

describe('forge getLogger() → ring buffer (MCP OAuth dashboard regression)', () => {
    beforeEach(() => {
        clearLogBuffer();
    });

    afterEach(() => {
        resetLogger();
    });

    it('routes getLogger() calls through the ring buffer when wired via getServerLogger()', () => {
        const { stream } = createCaptureStream();
        setServerLogger(pino({ level: 'debug' }, stream));

        // Replicate the serve.ts wiring: derive forge getLogger() from the captured server logger.
        setLogger(pinoAdapterForPipelineCore(getServerLogger().child({ store: 'ai-service' })));

        getLogger().debug(LogCategory.MCP, '[McpOauthManager] addPending id=req-1 server=github');
        getLogger().info(LogCategory.MCP, '[McpOauthManager] resolved id=req-1 status=completed');
        getLogger().warn(LogCategory.MCP, '[McpOauthManager] some warning');

        const history = getLogHistory({});
        expect(history.length).toBeGreaterThanOrEqual(3);
        const msgs = history.map(e => e.msg);
        expect(msgs.some(m => m.includes('[McpOauthManager] addPending id=req-1'))).toBe(true);
        expect(msgs.some(m => m.includes('[McpOauthManager] resolved id=req-1'))).toBe(true);
        expect(msgs.some(m => m.includes('[McpOauthManager] some warning'))).toBe(true);
    });
});
