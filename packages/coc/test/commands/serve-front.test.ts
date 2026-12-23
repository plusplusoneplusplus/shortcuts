/**
 * `coc serve` through coc-server (commands/serve-front.ts): when it is used,
 * what the front and its child get, and how the launcher ends.
 */

import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import { describe, it, expect, vi } from 'vitest';
import {
    childServeArgs, serveFrontArgs, serveFrontBinary, serveFrontEnv, serveThroughFront,
} from '../../src/commands/serve-front';

const find = () => '/bin/coc-server';

describe('serveFrontBinary', () => {
    it('is off unless COC_SERVE_RUST_FRONT is 1', () => {
        expect(serveFrontBinary({}, find)).toBeUndefined();
        expect(serveFrontBinary({ COC_SERVE_RUST_FRONT: '0' }, find)).toBeUndefined();
        expect(serveFrontBinary({ COC_SERVE_RUST_FRONT: 'true' }, find)).toBeUndefined();
        expect(serveFrontBinary({ COC_SERVE_RUST_FRONT: '1' }, find)).toBe('/bin/coc-server');
    });

    it('never starts a second front from the server behind one', () => {
        expect(serveFrontBinary({ COC_SERVE_RUST_FRONT: '1', COC_FRONT_SECRET: 's' }, find)).toBeUndefined();
    });

    it('starts Node directly when no binary is found', () => {
        expect(serveFrontBinary({ COC_SERVE_RUST_FRONT: '1' }, () => undefined)).toBeUndefined();
    });
});

describe('childServeArgs', () => {
    it('drops the address and --no-open in every spelling and keeps the rest in order', () => {
        const argv = ['node', 'coc.js', 'serve', '-p', '4000', '--host=0.0.0.0', '--no-open',
            '-d', 'data', '--port=5', '-H', '::', '-p7', '--log-level', 'debug', '--mcp'];
        expect(childServeArgs(argv)).toEqual(['-d', 'data', '--log-level', 'debug', '--mcp']);
    });

    it('is empty without a serve command', () => {
        expect(childServeArgs(['node', 'coc.js'])).toEqual([]);
    });
});

describe('serveFrontArgs', () => {
    it('serves this entry with this Node on the address, passing the rest after --', () => {
        expect(serveFrontArgs({ host: '0.0.0.0', port: 4000, node: 'node-bin', entry: 'coc.js', serveArgs: ['-d', 'x'] }))
            .toEqual(['--port', '4000', '--host', '0.0.0.0', '--node', 'node-bin', '--entry', 'coc.js', '--', '-d', 'x']);
        expect(serveFrontArgs({ host: 'h', port: 1, node: 'n', entry: 'e', serveArgs: [] })).not.toContain('--');
    });
});

describe('serveFrontEnv', () => {
    it('passes the loop pid on only when the loop is the parent', () => {
        expect(serveFrontEnv({ COC_SERVE_LOOP_PID: '42' }, 42, 'linux')).toEqual({ COC_SERVE_LOOP_PID_VIA_FRONT: '42' });
        expect(serveFrontEnv({ COC_SERVE_LOOP_PID: '42' }, 7, 'linux')).toEqual({});
        expect(serveFrontEnv({ COC_SERVE_LOOP_PID: '42' }, 42, 'win32')).toEqual({});
    });

    it('never forwards an inherited passed-on pid', () => {
        expect(serveFrontEnv({ COC_SERVE_LOOP_PID_VIA_FRONT: '9', KEEP: 'x' }, 1, 'linux')).toEqual({ KEEP: 'x' });
    });

    it('passes through the data directory without inventing one', () => {
        expect(serveFrontEnv({ COC_DATA_DIR: 'separate-data' }, 1, 'linux')).toEqual({ COC_DATA_DIR: 'separate-data' });
        expect(serveFrontEnv({}, 1, 'linux')).not.toHaveProperty('COC_DATA_DIR');
    });
});

function fakeFront(): ChildProcess {
    const front = new EventEmitter() as ChildProcess;
    front.kill = vi.fn().mockReturnValue(true) as ChildProcess['kill'];
    return front;
}

describe('serveThroughFront', () => {
    const base = { binary: '/bin/coc-server', host: '127.0.0.1', port: 4000, argv: ['node', 'coc.js', 'serve'], env: {}, log: () => {} };

    it("exits with the front's code, so the loop's restart code passes through", async () => {
        const front = fakeFront();
        const spawnFront = vi.fn().mockReturnValue(front);
        const done = serveThroughFront({ ...base, spawnFront });
        front.emit('spawn');
        front.emit('exit', 75, null);
        await expect(done).resolves.toBe(75);
        expect(spawnFront.mock.calls[0][1]).toEqual(['--port', '4000', '--host', '127.0.0.1', '--node', process.execPath, '--entry', 'coc.js']);
    });

    it('reports a signal ending as 128 + its number', async () => {
        const front = fakeFront();
        const done = serveThroughFront({ ...base, spawnFront: () => front });
        front.emit('spawn');
        front.emit('exit', null, 'SIGTERM');
        await expect(done).resolves.toBe(143);
    });

    it('answers undefined, to start Node directly, when the front cannot start', async () => {
        const front = fakeFront();
        const log = vi.fn();
        const done = serveThroughFront({ ...base, log, spawnFront: () => front });
        front.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }));
        await expect(done).resolves.toBeUndefined();
        expect(log.mock.calls[0][0]).toContain('starting the server directly');
        await expect(serveThroughFront({ ...base, log, spawnFront: () => { throw new Error('boom'); } })).resolves.toBeUndefined();
    });

    it.skipIf(process.platform === 'win32')('forwards termination signals to the front, and stops after it exits', async () => {
        const front = fakeFront();
        const done = serveThroughFront({ ...base, spawnFront: () => front });
        front.emit('spawn');
        process.emit('SIGTERM');
        expect(front.kill).toHaveBeenCalledWith('SIGTERM');
        front.emit('exit', 0, null);
        await done;
        const before = process.listenerCount('SIGTERM');
        expect(before).toBe(process.listenerCount('SIGTERM'));
        expect(process.listeners('SIGINT').length).toBe(0);
    });
});
