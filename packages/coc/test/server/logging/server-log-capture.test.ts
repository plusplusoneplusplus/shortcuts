/**
 * Tests for server-log-capture: entry building, the ring buffer and history
 * filters (AdminService ListLogs / WatchLogs read the same buffer).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
    captureEntry,
    clearLogBuffer,
    getLogHistory,
    buildLogEntry,
    numToLevel,
} from '../../../src/server/logging/server-log-capture';
import type { LogEntry } from '../../../src/server/logging/server-log-capture';

function fakeEntry(overrides: Partial<LogEntry> = {}): LogEntry {
    return {
        ts: new Date().toISOString(),
        level: 'info',
        msg: 'test message',
        component: 'http',
        ...overrides,
    };
}

beforeEach(() => { clearLogBuffer(); });
afterEach(() => { clearLogBuffer(); });

describe('server-log-capture: buildLogEntry', () => {
    it('handles string-only call form', () => {
        const entry = buildLogEntry(30, {}, ['hello world']);
        expect(entry?.msg).toBe('hello world');
        expect(entry?.level).toBe('info');
    });

    it('handles object + string call form', () => {
        const entry = buildLogEntry(40, {}, [{ requestId: 'abc' }, 'request failed']);
        expect(entry?.msg).toBe('request failed');
        expect(entry?.level).toBe('warn');
        expect((entry as any)?.requestId).toBe('abc');
    });

    it('propagates component from bindings', () => {
        const entry = buildLogEntry(30, { component: 'http' }, ['GET /api']);
        expect(entry?.component).toBe('http');
    });

    it('returns null for empty args', () => {
        expect(buildLogEntry(30, {}, [])).toBeNull();
    });

    it('numToLevel maps correctly', () => {
        expect(numToLevel(10)).toBe('trace');
        expect(numToLevel(20)).toBe('debug');
        expect(numToLevel(30)).toBe('info');
        expect(numToLevel(40)).toBe('warn');
        expect(numToLevel(50)).toBe('error');
        expect(numToLevel(60)).toBe('fatal');
        expect(numToLevel(99)).toBe('info'); // fallback
    });
});

// ── captureEntry + getLogHistory integration ──────────────────────────────────

describe('captureEntry + getLogHistory', () => {
    beforeEach(() => clearLogBuffer());
    afterEach(() => clearLogBuffer());

    it('captured entries appear in history', () => {
        captureEntry(fakeEntry({ msg: 'hello', level: 'info' }));
        const history = getLogHistory();
        expect(history.some((e: LogEntry) => e.msg === 'hello')).toBe(true);
    });

    it('history is newest-first', () => {
        captureEntry(fakeEntry({ msg: 'a', ts: '2024-01-01T10:00:00.000Z' }));
        captureEntry(fakeEntry({ msg: 'b', ts: '2024-01-01T10:00:01.000Z' }));
        const history = getLogHistory();
        expect(history[0].msg).toBe('b');
        expect(history[1].msg).toBe('a');
    });

    it('limit controls max entries returned', () => {
        for (let i = 0; i < 20; i++) captureEntry(fakeEntry({ msg: `m${i}` }));
        const history = getLogHistory({ limit: 5 });
        expect(history).toHaveLength(5);
    });
});

// ── sessionId filtering ──────────────────────────────────────────────────────

describe('getLogHistory: sessionId filter', () => {
    beforeEach(() => clearLogBuffer());
    afterEach(() => clearLogBuffer());

    it('returns only entries matching sessionId', () => {
        captureEntry(fakeEntry({ msg: 'a', sessionId: 'sess-1' }));
        captureEntry(fakeEntry({ msg: 'b', sessionId: 'sess-2' }));
        captureEntry(fakeEntry({ msg: 'c', sessionId: 'sess-1' }));
        captureEntry(fakeEntry({ msg: 'd' })); // no sessionId

        const history = getLogHistory({ sessionId: 'sess-1' });
        expect(history).toHaveLength(2);
        expect(history.every((e: LogEntry) => e.sessionId === 'sess-1')).toBe(true);
    });

    it('returns nothing when no entries match sessionId', () => {
        captureEntry(fakeEntry({ msg: 'a', sessionId: 'sess-1' }));
        const history = getLogHistory({ sessionId: 'sess-nonexistent' });
        expect(history).toHaveLength(0);
    });

    it('combines sessionId with level filter', () => {
        captureEntry(fakeEntry({ msg: 'debug', level: 'debug', sessionId: 'sess-1' }));
        captureEntry(fakeEntry({ msg: 'info', level: 'info', sessionId: 'sess-1' }));
        captureEntry(fakeEntry({ msg: 'warn', level: 'warn', sessionId: 'sess-2' }));

        const history = getLogHistory({ sessionId: 'sess-1', level: 'info' });
        expect(history).toHaveLength(1);
        expect(history[0].msg).toBe('info');
    });
});

describe('getLogHistory: search includes sessionId', () => {
    beforeEach(() => clearLogBuffer());
    afterEach(() => clearLogBuffer());

    it('search matches sessionId field', () => {
        captureEntry(fakeEntry({ msg: 'some log', sessionId: 'abc-123-def' }));
        captureEntry(fakeEntry({ msg: 'other log' }));

        const history = getLogHistory({ search: 'abc-123' });
        expect(history).toHaveLength(1);
        expect(history[0].sessionId).toBe('abc-123-def');
    });

    it('search matches partial sessionId', () => {
        captureEntry(fakeEntry({ msg: 'log', sessionId: 'my-session-xyz' }));
        const history = getLogHistory({ search: 'session-xyz' });
        expect(history).toHaveLength(1);
    });
});

describe('buildLogEntry: sessionId from bindings', () => {
    it('preserves sessionId from child bindings', () => {
        const entry = buildLogEntry(20, { component: 'ai-service', sessionId: 'sess-42' }, ['Turn started']);
        expect(entry).not.toBeNull();
        expect(entry!.sessionId).toBe('sess-42');
        expect(entry!.component).toBe('ai-service');
        expect(entry!.msg).toBe('Turn started');
    });

    it('preserves sessionId from merge object', () => {
        const entry = buildLogEntry(30, {}, [{ sessionId: 'sess-99' }, 'Permission request']);
        expect(entry).not.toBeNull();
        expect(entry!.sessionId).toBe('sess-99');
        expect(entry!.msg).toBe('Permission request');
    });

    it('omits sessionId when not provided', () => {
        const entry = buildLogEntry(30, { component: 'http' }, ['GET /api']);
        expect(entry).not.toBeNull();
        expect(entry!.sessionId).toBeUndefined();
    });
});
