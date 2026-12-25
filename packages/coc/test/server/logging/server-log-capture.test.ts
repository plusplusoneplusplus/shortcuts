/** Every log call becomes one entry that is passed on to who keeps them. */

import { describe, it, expect, afterEach } from 'vitest';
import {
    captureEntry,
    buildLogEntry,
    numToLevel,
    setLogKeeper,
} from '../../../src/server/logging/server-log-capture';
import type { LogEntry } from '../../../src/server/logging/server-log-capture';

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

describe('captureEntry', () => {
    afterEach(() => setLogKeeper(undefined));

    const entry = (msg: string): LogEntry => ({ ts: '2026-01-02T03:04:05.000Z', level: 'info', msg });

    it('keeps the last thousand lines until someone takes them, and then passes each one on', () => {
        setLogKeeper(() => {});
        setLogKeeper(undefined);
        for (let i = 0; i < 1002; i++) {captureEntry(entry(`m${i}`));}
        const kept: string[] = [];
        setLogKeeper(line => { kept.push(line.msg); });
        expect(kept).toHaveLength(1000);
        expect([kept[0], kept[999]]).toEqual(['m2', 'm1001']);
        captureEntry(entry('later'));
        expect(kept.at(-1)).toBe('later');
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
