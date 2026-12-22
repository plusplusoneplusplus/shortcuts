/**
 * The native language-server connection against a scripted server process
 * (`fixtures/lsp/scripted-server.cjs`). These carry over the behaviour coc's
 * TypeScript `connection.test.ts` and `jsonrpc.test.ts` pinned: framing, ids,
 * errors, deadlines and their suspension, cancellation, server requests,
 * disposal and the process exit.
 */
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
    LanguageServerConnection,
    LanguageServerRequestError,
    LanguageServerSpawnError,
    type LanguageServerConnectionOptions,
} from '../src/language-server-connection';

const SERVER = path.join(__dirname, 'fixtures/lsp/scripted-server.cjs');

const open: LanguageServerConnection[] = [];

function start(options: Partial<LanguageServerConnectionOptions> = {}) {
    const errors: Error[] = [];
    const exits: string[] = [];
    const connection = new LanguageServerConnection({
        command: process.execPath,
        args: [SERVER],
        onError: (error) => errors.push(error),
        onExit: (how) => exits.push(how),
        ...options,
    });
    open.push(connection);
    return { connection, errors, exits };
}

afterEach(async () => {
    for (const connection of open.splice(0)) {
        connection.dispose();
        connection.kill('SIGKILL');
        await connection.waitForExit();
    }
});

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error('condition not met');
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

interface Received {
    messages: { id?: unknown; method?: string; params?: unknown; result?: unknown; error?: unknown }[];
    firstRaw: string;
}

function frame(body: string): string {
    return `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`;
}

describe('LanguageServerConnection', () => {
    it('frames requests with byte lengths and incrementing ids, and resolves results', async () => {
        const { connection } = start();
        expect(connection.pid).toBeGreaterThan(0);
        await expect(connection.sendRequest('echo', { text: 'ünï 😀\r\nline' })).resolves.toEqual({ text: 'ünï 😀\r\nline' });
        await expect(connection.sendRequest('echo', null)).resolves.toBeNull();
        await expect(connection.sendRequest('noResult')).resolves.toBeUndefined();
        const received = await connection.sendRequest<Received>('received');
        const body = '{"jsonrpc":"2.0","id":1,"method":"echo","params":{"text":"ünï 😀\\r\\nline"}}';
        expect(received.firstRaw).toBe(frame(body));
        expect(received.messages.map((m) => m.id)).toEqual([1, 2, 3]);
        expect(received.messages[2]).toEqual({ jsonrpc: '2.0', id: 3, method: 'noResult' });
        expect(connection.pendingRequestCount).toBe(0);
    });

    it('rejects with the server error body', async () => {
        const { connection } = start();
        const error = await connection.sendRequest('fail').catch((e: unknown) => e);
        expect(error).toBeInstanceOf(LanguageServerRequestError);
        expect(error).toMatchObject({ failure: 'server-error', method: 'fail', message: 'boom', code: -32001, data: { why: 'test' } });
        await expect(connection.sendRequest('echo', 1)).resolves.toBe(1);
    });

    it('times out and asks the server to cancel', async () => {
        const { connection } = start({ requestTimeoutMs: 50 });
        const error = await connection.sendRequest('slow').catch((e: unknown) => e);
        expect(error).toMatchObject({ failure: 'timeout', message: 'slow timed out after 50ms' });
        await waitFor(() => connection.pendingRequestCount === 0);
        const received = await connection.sendRequest<Received>('received', undefined, { timeoutMs: 5_000 });
        expect(received.messages).toContainEqual({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id: 1 } });
    });

    it('suspends normal request deadlines while the server is indexing', async () => {
        const { connection } = start({ requestTimeoutMs: 80 });
        connection.setRequestTimeoutsSuspended(true);
        let settled = false;
        const request = connection.sendRequest('slow').finally(() => {
            settled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(settled).toBe(false);
        connection.setRequestTimeoutsSuspended(false);
        await expect(request).rejects.toMatchObject({ failure: 'timeout' });
    });

    it('keeps non-suspendable lifecycle request deadlines active', async () => {
        const { connection } = start();
        connection.setRequestTimeoutsSuspended(true);
        await expect(connection.sendRequest('slow', null, { timeoutMs: 50, suspendable: false })).rejects.toMatchObject({
            failure: 'timeout',
            message: 'slow timed out after 50ms',
        });
    });

    it('cancels through an abort signal, and sends nothing for one already aborted', async () => {
        const { connection } = start();
        const controller = new AbortController();
        const request = connection.sendRequest('slow', {}, { signal: controller.signal });
        controller.abort();
        await expect(request).rejects.toMatchObject({ failure: 'cancelled', message: 'slow was cancelled' });
        await expect(connection.sendRequest('slow', {}, { signal: controller.signal })).rejects.toMatchObject({
            failure: 'cancelled',
        });
        const received = await connection.sendRequest<Received>('received');
        expect(received.messages.map((m) => m.method)).toEqual(['slow', '$/cancelRequest']);
        expect(received.messages[1].params).toEqual({ id: 1 });
    });

    it('drops a late reply that belongs to a settled request', async () => {
        const { connection, errors } = start();
        await expect(connection.sendRequest('lateReply', { ms: 150 }, { timeoutMs: 30 })).rejects.toMatchObject({ failure: 'timeout' });
        await new Promise((resolve) => setTimeout(resolve, 250));
        await expect(connection.sendRequest('echo', 'next')).resolves.toBe('next');
        expect(errors).toEqual([]);
    });

    it('routes notifications to every subscriber, survives a throwing one and stops after unsubscribe', async () => {
        const { connection, errors } = start();
        const first: unknown[] = [];
        const second: unknown[] = [];
        const offFirst = connection.onNotification('ping', (params) => first.push(params));
        connection.onNotification('ping', () => {
            throw new Error('handler failed');
        });
        connection.onNotification('ping', (params) => second.push(params));
        await connection.sendRequest('notify', { method: 'ping', params: { n: 1 } });
        await waitFor(() => second.length === 1);
        offFirst();
        await connection.sendRequest('notify', { method: 'ping', params: { n: 2 } });
        await waitFor(() => second.length === 2);
        expect(first).toEqual([{ n: 1 }]);
        expect(second).toEqual([{ n: 1 }, { n: 2 }]);
        expect(errors.map((e) => e.message)).toEqual(['handler failed', 'handler failed']);
    });

    it('answers server requests, refuses unhandled ones and reports throwing handlers', async () => {
        const { connection } = start();
        connection.onRequest('workspace/configuration', (params) => [{ echoed: params }]);
        connection.onRequest('throws', () => {
            throw new Error('handler exploded');
        });
        await expect(
            connection.sendRequest('ask', { id: 7, method: 'workspace/configuration', params: { items: [] } }),
        ).resolves.toEqual({ jsonrpc: '2.0', id: 7, result: [{ echoed: { items: [] } }] });
        await expect(connection.sendRequest('ask', { id: 'str', method: 'missing' })).resolves.toEqual({
            jsonrpc: '2.0',
            id: 'str',
            error: { code: -32601, message: 'Unhandled request: missing' },
        });
        await expect(connection.sendRequest('ask', { id: 8, method: 'throws' })).resolves.toEqual({
            jsonrpc: '2.0',
            id: 8,
            error: { code: -32603, message: 'handler exploded' },
        });
        await expect(connection.sendRequest('ask', { id: 9, method: 5 })).resolves.toEqual({
            jsonrpc: '2.0',
            id: 9,
            error: { code: -32601, message: 'Unhandled request: 5' },
        });
    });

    it('rejects everything in flight when disposed and refuses new traffic', async () => {
        const { connection } = start();
        const pending = connection.sendRequest('slow');
        connection.dispose('Language server stopped');
        await expect(pending).rejects.toMatchObject({ failure: 'closed', message: 'Language server stopped' });
        await expect(connection.sendRequest('echo')).rejects.toMatchObject({
            failure: 'closed',
            message: 'Connection is closed; echo was not sent',
        });
        expect(connection.sendNotification('initialized', {})).toBe(false);
        expect(connection.isClosed).toBe(true);
        expect(connection.hasExited).toBe(false);
    });

    it('rejects pending requests and reports the exit when the server exits', async () => {
        const { connection, exits } = start();
        await connection.sendRequest('stderr', { text: 'fatal: something broke\n' });
        const pending = connection.sendRequest('slow');
        expect(connection.sendNotification('exit', { code: 3 })).toBe(true);
        await expect(pending).rejects.toMatchObject({ failure: 'closed', message: 'Language server closed the connection' });
        await connection.waitForExit();
        expect(exits).toEqual(['exit code 3']);
        expect(connection.hasExited).toBe(true);
        expect(connection.stderrTail()).toBe('fatal: something broke\n');
        expect(connection.kill()).toBe(false);
    });

    it.skipIf(process.platform === 'win32')('names the signal that ended a killed server', async () => {
        const { connection, exits } = start();
        await connection.sendRequest('echo', 1);
        expect(connection.kill()).toBe(true);
        await connection.waitForExit();
        expect(exits).toEqual(['signal SIGTERM']);
    });

    it('throws a spawn error with Node’s code and message for a missing executable', () => {
        let error: unknown;
        try {
            start({ command: 'coc-language-server-that-does-not-exist', args: [] });
        } catch (e) {
            error = e;
        }
        expect(error).toBeInstanceOf(LanguageServerSpawnError);
        expect(error).toMatchObject({
            code: 'ENOENT',
            message: 'spawn coc-language-server-that-does-not-exist ENOENT',
        });
    });

    it('reads frames split across writes, other headers and header casing', async () => {
        const { connection, errors } = start();
        const seen: unknown[] = [];
        connection.onNotification('n', (params) => seen.push(params));
        const body = JSON.stringify({ jsonrpc: '2.0', method: 'n', params: { text: '😀ü' } });
        const bytes = Buffer.from(frame(body), 'utf8');
        const split = bytes.indexOf(Buffer.from('😀', 'utf8')) + 2;
        const other = `content-length: ${Buffer.byteLength(body)}\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n${body}`;
        await connection.sendRequest('raw', {
            chunks: [
                { base64: bytes.subarray(0, 10).toString('base64') },
                { base64: bytes.subarray(10, split).toString('base64') },
                { base64: bytes.subarray(split).toString('base64') },
                other,
            ],
            delayMs: 20,
        });
        await waitFor(() => seen.length === 2);
        expect(seen).toEqual([{ text: '😀ü' }, { text: '😀ü' }]);
        expect(errors).toEqual([]);
    });

    it('reports unusable frames and messages, and keeps reading', async () => {
        const { connection, errors } = start();
        const seen: unknown[] = [];
        connection.onNotification('n', (params) => seen.push(params));
        const ok = frame(JSON.stringify({ jsonrpc: '2.0', method: 'n', params: 1 }));
        await connection.sendRequest('raw', {
            chunks: [
                'X-Other: 1\r\n\r\n',
                'Content-Length: abc\r\n\r\n',
                ok,
                frame(''),
                frame('{not json'),
                frame('{"jsonrpc":"2.0"}'),
                frame('{"jsonrpc":"2.0","id":null,"error":{"code":1,"message":"lost"}}'),
                frame('[1,2]'),
                ok,
            ],
        });
        await waitFor(() => seen.length === 2);
        const messages = errors.map((e) => e.message);
        expect(messages[0]).toBe('Unusable message header: "X-Other: 1"');
        expect(messages[1]).toBe('Unusable message header: "Content-Length: abc"');
        expect(messages[2]).toMatch(/^Message body is not JSON: SyntaxError: /);
        expect(messages[3]).toMatch(/^Message body is not JSON: SyntaxError: /);
        expect(messages.slice(4)).toEqual([
            'Unroutable message: {"jsonrpc":"2.0"}',
            'Response without an id: lost',
            'Unroutable message: [1,2]',
        ]);
        await expect(connection.sendRequest('echo', 'still')).resolves.toBe('still');
    });

    it('refuses a frame larger than the limit instead of buffering it', async () => {
        const { connection, errors } = start();
        await connection.sendRequest('raw', { chunks: ['Content-Length: 99999999999\r\n\r\n'], delayMs: 50 });
        await waitFor(() => errors.length === 1);
        expect(errors[0].message).toBe('Message of 99999999999 bytes exceeds the 33554432 byte limit');
    });
});
