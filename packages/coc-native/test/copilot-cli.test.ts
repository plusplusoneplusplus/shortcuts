import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { CopilotCliClosedError, CopilotCliConnection, CopilotCliRpcError } from '../src/copilot-cli';

const FAKE_CLI = path.join(__dirname, '../rust/core/tests/fixtures/copilot/fake-cli.cjs');

function start(): CopilotCliConnection {
    return new CopilotCliConnection({ command: process.execPath, args: [FAKE_CLI] });
}

describe('CopilotCliConnection', () => {
    it('starts the CLI headless on stdio and round-trips requests', async () => {
        const cli = start();
        try {
            expect(cli.pid).toBeGreaterThan(0);
            await expect(cli.request('connect', {})).resolves.toEqual({
                protocolVersion: 3,
                argv: ['--headless', '--no-auto-update', '--stdio'],
            });
            await expect(cli.request('echo', { a: [1.5, 'ünï'], z: null })).resolves.toEqual({ a: [1.5, 'ünï'], z: null });
            await expect(cli.request('split')).resolves.toEqual({ text: 'ünïcode' });
        } finally {
            cli.dispose();
        }
    });

    it('rejects with the CLI error code, message and data', async () => {
        const cli = start();
        try {
            const error = await cli.request('fail').catch((e: unknown) => e);
            expect(error).toBeInstanceOf(CopilotCliRpcError);
            expect(error).toMatchObject({ code: -32001, message: 'nope', data: { why: 1 } });
            await expect(cli.request('fail_bare')).rejects.toMatchObject({ code: -32603, message: 'Unknown Copilot CLI error' });
            await expect(cli.request('missing')).rejects.toMatchObject({ code: -32601, message: 'Unhandled method missing' });
        } finally {
            cli.dispose();
        }
    });

    it('delivers notifications and answers CLI requests through handlers', async () => {
        const cli = start();
        try {
            const events: unknown[] = [];
            cli.onNotification('session.event', params => events.push(params));
            await cli.request('notify_twice');
            expect(events).toEqual([
                { sessionId: 's', event: { type: 'a' } },
                { sessionId: 's', event: { type: 'b', text: 'héllo' } },
            ]);

            // No handler: the CLI gets "method not found".
            await expect(cli.request('ask')).resolves.toEqual({
                error: { code: -32601, message: 'Unhandled method userInput.request' },
            });
            cli.onRequest('userInput.request', async params => ({ answer: 'yes', asked: params }));
            await expect(cli.request('ask')).resolves.toEqual({ answer: 'yes', asked: { question: 'ok?' } });
            cli.onRequest('userInput.request', () => {
                throw Object.assign(new Error('no user'), { code: -32002 });
            });
            await expect(cli.request('ask')).resolves.toEqual({ error: { code: -32002, message: 'no user' } });
            cli.onRequest('userInput.request', () => {
                throw new Error('broken');
            });
            await expect(cli.request('ask')).resolves.toEqual({ error: { code: -32603, message: 'broken' } });
        } finally {
            cli.dispose();
        }
    });

    it('fails waiting requests and later calls with the exit code and stderr', async () => {
        const cli = start();
        const closed = new Promise<string>(resolve => cli.onClose(resolve));
        const error = await cli.request('exit').catch((e: unknown) => e);
        expect(error).toBeInstanceOf(CopilotCliClosedError);
        expect((error as Error).message).toBe('CLI server exited with code 3\nstderr: bye');
        await expect(closed).resolves.toBe('CLI server exited with code 3\nstderr: bye');
        expect(cli.closedReason).toBe('CLI server exited with code 3\nstderr: bye');
        await expect(cli.request('echo')).rejects.toBeInstanceOf(CopilotCliClosedError);
        const late: string[] = [];
        cli.onClose(reason => late.push(reason));
        expect(late).toEqual(['CLI server exited with code 3\nstderr: bye']);
    });

    it('lets the CLI exit on its own after its input ends', async () => {
        const cli = start();
        await cli.request('connect', {});
        const closed = new Promise<string>(resolve => cli.onClose(resolve));
        cli.endInput();
        await expect(closed).resolves.toBe('CLI server exited with code 0');
        expect(cli.closedReason).toBe('CLI server exited with code 0');
        cli.endInput();
        cli.dispose();
    });

    it('closes with its own reason when disposed', async () => {
        const cli = start();
        await cli.request('connect', {});
        const closed = new Promise<string>(resolve => cli.onClose(resolve));
        const pending = cli.request('ask').catch((e: unknown) => e);
        cli.dispose();
        await expect(closed).resolves.toBe('Copilot CLI connection closed');
        await expect(pending).resolves.toBeInstanceOf(CopilotCliClosedError);
    });

    it('throws when the program cannot start', () => {
        expect(() => new CopilotCliConnection({ command: 'coc-no-such-copilot', args: [] }))
            .toThrow('Failed to start CLI server: spawn coc-no-such-copilot ENOENT');
    });

    it('rejects params that are not JSON-serializable', async () => {
        const cli = start();
        try {
            const cyclic: Record<string, unknown> = {};
            cyclic.self = cyclic;
            await expect(cli.request('echo', cyclic)).rejects.toThrow(/circular/i);
        } finally {
            cli.dispose();
        }
    });
});
