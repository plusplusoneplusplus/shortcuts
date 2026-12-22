/**
 * AC-03 — server-side scrollback ring buffer.
 *
 * Covers the manager-side buffer (held natively): every PTY chunk is retained
 * as raw bytes and the buffer is trimmed from the front once the byte cap is
 * exceeded. Decoding a UTF-8 sequence split across two chunks is covered by
 * `rust/core/tests/terminal_sessions.rs`, since JS strings cannot split one.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { IPty } from '../../src/terminal-sessions';
import {
    TerminalSessionManager,
    SCROLLBACK_MAX_BYTES,
} from '../../src/terminal-sessions';

interface MockPty extends IPty {
    _emitData: (data: string) => void;
    _emitExit: (code: number, signal?: number) => void;
}

function createMockPty(): MockPty {
    const dataListeners: Array<(data: string) => void> = [];
    const exitListeners: Array<(e: { exitCode: number; signal?: number }) => void> = [];
    return {
        pid: Math.floor(Math.random() * 10000) + 1000,
        cols: 80,
        rows: 24,
        write: vi.fn(),
        resize: vi.fn(),
        kill: vi.fn(),
        onData: vi.fn((cb: (data: string) => void) => {
            dataListeners.push(cb);
            return { dispose: () => { dataListeners.splice(dataListeners.indexOf(cb), 1); } };
        }),
        onExit: vi.fn((cb: (e: { exitCode: number; signal?: number }) => void) => {
            exitListeners.push(cb);
            return { dispose: () => { exitListeners.splice(exitListeners.indexOf(cb), 1); } };
        }),
        _emitData: (data: string) => dataListeners.forEach(cb => cb(data)),
        _emitExit: (code: number, signal?: number) =>
            exitListeners.forEach(cb => cb({ exitCode: code, signal })),
    };
}

let lastMockPty: MockPty;
const mockSpawn = vi.fn(() => {
    lastMockPty = createMockPty();
    return lastMockPty;
});

function createManager(): TerminalSessionManager {
    return new TerminalSessionManager({ ptyModule: { spawn: mockSpawn } } as any);
}

describe('terminal scrollback (AC-03)', () => {
    let manager: TerminalSessionManager;

    beforeEach(() => {
        mockSpawn.mockClear();
    });

    afterEach(() => {
        if (manager) manager.destroyAll();
    });

    describe('appending output', () => {
        /** A session and a way to feed its PTY output. */
        function sessionWithOutput() {
            manager = createManager();
            const session = manager.createSession('ws-1', '/tmp/ws-1');
            const pty = lastMockPty;
            return { session, emit: (data: string) => pty._emitData(data), text: () => manager.getScrollback(session.id)!.data };
        }

        it('accumulates chunks and tracks their byte length', () => {
            const { session, emit, text } = sessionWithOutput();
            emit('hello ');
            emit('world');

            expect(session.bufferBytes).toBe(11);
            expect(session.truncated).toBe(false);
            expect(text()).toBe('hello world');
        });

        it('counts bytes, not characters, for multi-byte output', () => {
            const { session, emit } = sessionWithOutput();
            emit('日本語');

            expect(session.bufferBytes).toBe(9);
        });

        it('ignores empty chunks', () => {
            const { session, emit, text } = sessionWithOutput();
            emit('');

            expect(session.bufferBytes).toBe(0);
            expect(text()).toBe('');
        });

        it('drops the oldest chunks once the byte cap is exceeded', () => {
            const { session, emit } = sessionWithOutput();
            const chunk = 'x'.repeat(64 * 1024);
            // 20 x 64 KiB = 1.25 MiB, comfortably past the 1 MiB cap
            for (let i = 0; i < 20; i++) emit(chunk);

            expect(session.bufferBytes).toBeLessThanOrEqual(SCROLLBACK_MAX_BYTES);
            expect(session.truncated).toBe(true);
        });

        it('keeps the newest output and drops the oldest', () => {
            const { session, emit, text } = sessionWithOutput();
            emit(`OLDEST${'x'.repeat(SCROLLBACK_MAX_BYTES - 6)}`);
            emit('NEWEST');

            expect(text()).toContain('NEWEST');
            expect(text()).not.toContain('OLDEST');
            expect(session.bufferBytes).toBeLessThanOrEqual(SCROLLBACK_MAX_BYTES);
        });

        it('keeps only the tail of a single chunk larger than the cap', () => {
            const { session, emit, text } = sessionWithOutput();
            emit(`${'a'.repeat(SCROLLBACK_MAX_BYTES + 100)}TAIL`);

            expect(session.bufferBytes).toBe(SCROLLBACK_MAX_BYTES);
            expect(session.truncated).toBe(true);
            expect(text().endsWith('TAIL')).toBe(true);
        });
    });

    describe('manager buffering', () => {
        it('buffers PTY output on the session', () => {
            manager = createManager();
            const session = manager.createSession('ws-1', '/tmp/ws-1');

            lastMockPty._emitData('line 1\r\n');
            lastMockPty._emitData('line 2\r\n');

            expect(session.bufferBytes).toBe(16);
            expect(manager.getScrollback(session.id)).toEqual({
                data: 'line 1\r\nline 2\r\n',
                truncated: false,
            });
        });

        it('starts a new session with an empty buffer', () => {
            manager = createManager();
            const session = manager.createSession('ws-1', '/tmp/ws-1');

            expect(session.bufferBytes).toBe(0);
            expect(manager.getScrollback(session.id)).toEqual({ data: '', truncated: false });
        });

        it('stays under the byte cap when more than 1 MiB flows through', () => {
            manager = createManager();
            const session = manager.createSession('ws-1', '/tmp/ws-1');

            const chunk = 'y'.repeat(32 * 1024);
            for (let i = 0; i < 40; i++) {
                lastMockPty._emitData(chunk);
            }

            expect(session.bufferBytes).toBeLessThanOrEqual(SCROLLBACK_MAX_BYTES);
            expect(manager.getScrollback(session.id)?.truncated).toBe(true);
        });

        it('returns undefined for an unknown session', () => {
            manager = createManager();

            expect(manager.getScrollback('nope')).toBeUndefined();
        });
    });
});
