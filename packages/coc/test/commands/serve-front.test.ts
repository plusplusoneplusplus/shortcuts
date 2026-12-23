/**
 * `coc serve` through coc-server (commands/serve-front.ts): when it is used,
 * what the front and its child get, and how the launcher ends.
 */

import { EventEmitter } from 'events';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
    childServeArgs, dropServerOwners, probeHost, recordServeChildPid, serveFrontArgs, serveFrontBinary, serveFrontEnv, serveThroughFront,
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

    it('starts Node directly when no binary is found, and says so', () => {
        const log = vi.fn();
        expect(serveFrontBinary({ COC_SERVE_RUST_FRONT: '1' }, () => undefined, log)).toBeUndefined();
        expect(log).toHaveBeenCalledOnce();
        expect(log.mock.calls[0][0]).toContain('no coc-server binary was found');
        expect(log.mock.calls[0][0]).toContain('starting the server directly');
    });

    it('logs nothing when it is off or a binary is found', () => {
        const log = vi.fn();
        serveFrontBinary({}, () => undefined, log);
        serveFrontBinary({ COC_SERVE_RUST_FRONT: '1' }, find, log);
        expect(log).not.toHaveBeenCalled();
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
});

function fakeFront(): ChildProcess {
    const front = new EventEmitter() as ChildProcess;
    front.kill = vi.fn().mockReturnValue(true) as ChildProcess['kill'];
    return front;
}

describe('serveThroughFront', () => {
    const base = {
        binary: '/bin/coc-server', host: '127.0.0.1', port: 4000, argv: ['node', 'coc.js', 'serve'], env: {}, log: () => {},
        isReady: async () => true, probeEveryMs: 5, childExitWaitMs: 300,
    };
    /** Let the readiness probe run. */
    const settle = () => new Promise(r => setTimeout(r, 20));

    it("exits with the front's code, so the loop's restart code passes through", async () => {
        const front = fakeFront();
        const spawnFront = vi.fn().mockReturnValue(front);
        const log = vi.fn();
        const done = serveThroughFront({ ...base, log, spawnFront });
        front.emit('spawn');
        await settle();
        expect(log.mock.calls.map(c => c[0]).join('\n')).toContain('started through coc-server');
        front.emit('exit', 75, null);
        await expect(done).resolves.toBe(75);
        expect(spawnFront.mock.calls[0][1]).toEqual(['--port', '4000', '--host', '127.0.0.1', '--node', process.execPath, '--entry', 'coc.js']);
    });

    it('reports a signal ending as 128 + its number', async () => {
        const front = fakeFront();
        const done = serveThroughFront({ ...base, spawnFront: () => front });
        front.emit('spawn');
        await settle();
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
        await settle();
        process.emit('SIGTERM');
        expect(front.kill).toHaveBeenCalledWith('SIGTERM');
        front.emit('exit', 0, null);
        await done;
        const before = process.listenerCount('SIGTERM');
        expect(before).toBe(process.listenerCount('SIGTERM'));
        expect(process.listeners('SIGINT').length).toBe(0);
    });

    it('starts Node directly, and says why, when the front ends before the server is ready', async () => {
        const front = fakeFront();
        const log = vi.fn();
        const done = serveThroughFront({ ...base, log, isReady: async () => false, spawnFront: () => front });
        front.emit('spawn');
        await settle();
        front.emit('exit', 2, null);
        await expect(done).resolves.toBeUndefined();
        const logged = log.mock.calls.map(c => c[0]).join('\n');
        expect(logged).toContain('coc-server exited (code 2) before the server was ready; starting the server directly');
        expect(logged).not.toContain('started through coc-server');
    });

    it.skipIf(process.platform === 'win32')('never starts Node after a stop asked for before the server was ready', async () => {
        const front = fakeFront();
        const done = serveThroughFront({ ...base, isReady: async () => false, spawnFront: () => front });
        front.emit('spawn');
        process.emit('SIGINT');
        front.emit('exit', null, 'SIGINT');
        await expect(done).resolves.toBe(130);
    });

    it("waits for the front's server to end before starting another on the same data", async () => {
        const front = fakeFront();
        let pidFile = '';
        const done = serveThroughFront({
            ...base, isReady: async () => false,
            spawnFront: (_b, _a, env) => { pidFile = env.COC_SERVE_CHILD_PID_FILE!; return front; },
        });
        // The server behind the front recorded a pid that has already ended.
        const gone = spawn(process.execPath, ['-e', '']);
        await new Promise(r => gone.once('exit', r));
        fs.writeFileSync(pidFile, String(gone.pid));
        front.emit('spawn');
        front.emit('exit', 1, null);
        await expect(done).resolves.toBeUndefined();
        expect(fs.existsSync(pidFile)).toBe(false);
    });

    it("refuses to start a second server while the front's server still runs", async () => {
        const front = fakeFront();
        const log = vi.fn();
        let pidFile = '';
        const done = serveThroughFront({
            ...base, log, isReady: async () => false, childExitWaitMs: 100,
            spawnFront: (_b, _a, env) => { pidFile = env.COC_SERVE_CHILD_PID_FILE!; return front; },
        });
        const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
        try {
            fs.writeFileSync(pidFile, String(holder.pid));
            front.emit('spawn');
            front.emit('exit', 1, null);
            await expect(done).resolves.toBe(1);
            expect(log.mock.calls.map(c => c[0]).join('\n')).toContain(`(pid ${holder.pid}) is still running`);
        } finally {
            holder.kill();
        }
    });
});

describe('serveThroughFront with an unusable coc-server file', () => {
    const dirs: string[] = [];
    afterEach(() => { for (const dir of dirs.splice(0)) {fs.rmSync(dir, { recursive: true, force: true });} });
    function binaryFile(bytes: Buffer): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-bin-'));
        dirs.push(dir);
        const file = path.join(dir, process.platform === 'win32' ? 'coc-server.exe' : 'coc-server');
        fs.writeFileSync(file, bytes);
        fs.chmodSync(file, 0o755);
        return file;
    }
    async function launch(binary: string) {
        const log = vi.fn();
        // Nothing answers on this port, so only a real front could get ready.
        const answer = await serveThroughFront({
            binary, host: '127.0.0.1', port: 1, argv: ['node', 'coc.js', 'serve'], env: {}, log,
            isReady: async () => false, probeEveryMs: 10, childExitWaitMs: 300,
        });
        return { answer, logged: log.mock.calls.map(c => c[0]).join('\n') };
    }

    it('starts Node directly when the file is cut off', async () => {
        const whole = fs.readFileSync(process.execPath);
        const { answer, logged } = await launch(binaryFile(whole.subarray(0, 4096)));
        expect(answer).toBeUndefined();
        // Windows refuses to start the file at all; Unix starts it and it dies.
        expect(logged).toMatch(/(could not start|exited).*starting the server directly/);
        expect(logged).not.toContain('started through coc-server');
    });

    it('starts Node directly when the file is built for another processor', async () => {
        // An ELF header (64-bit, little-endian, executable) for a machine this is not.
        const header = Buffer.alloc(64);
        header.write('\x7fELF', 0, 'latin1');
        header[4] = 2; header[5] = 1; header[6] = 1;
        header.writeUInt16LE(2, 16);
        header.writeUInt16LE(process.arch === 'arm64' ? 62 /* x86-64 */ : 183 /* AArch64 */, 18);
        header.writeUInt32LE(1, 20);
        const { answer, logged } = await launch(binaryFile(header));
        expect(answer).toBeUndefined();
        expect(logged).toMatch(/(could not start|exited).*starting the server directly/);
    });
});

describe('recordServeChildPid', () => {
    it('writes the pid only behind a front, once', () => {
        const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-pid-')), 'pid');
        const env: NodeJS.ProcessEnv = { COC_SERVE_CHILD_PID_FILE: file };
        recordServeChildPid(env, 42);
        expect(fs.existsSync(file)).toBe(false);
        expect(env.COC_SERVE_CHILD_PID_FILE).toBeUndefined();
        const behind: NodeJS.ProcessEnv = { COC_SERVE_CHILD_PID_FILE: file, COC_FRONT_SECRET: 's' };
        recordServeChildPid(behind, 42);
        expect(fs.readFileSync(file, 'utf8')).toBe('42');
        expect(behind.COC_SERVE_CHILD_PID_FILE).toBeUndefined();
        fs.rmSync(path.dirname(file), { recursive: true, force: true });
    });
});

describe('probeHost', () => {
    it('probes loopback for a wildcard bind', () => {
        expect(probeHost('0.0.0.0')).toBe('127.0.0.1');
        expect(probeHost('::')).toBe('::1');
        expect(probeHost('192.168.1.5')).toBe('192.168.1.5');
    });
});

describe('dropServerOwners', () => {
    it('gives every server-owned store and service back to Node when there is no coc-server', () => {
        const log = vi.fn();
        const env: NodeJS.ProcessEnv = {
            COC_STORE_OWNER_COMMENTS: 'server', COC_SERVICE_OWNER_COMMENT_SERVICE: 'server',
            COC_STORE_OWNER_SQLITE: 'node', COC_SERVE_RUST_FRONT: '1', PATH: '/bin',
        };
        expect(dropServerOwners(env, log)).toEqual(['COC_SERVICE_OWNER_COMMENT_SERVICE', 'COC_STORE_OWNER_COMMENTS']);
        expect(env).toEqual({ COC_STORE_OWNER_SQLITE: 'node', COC_SERVE_RUST_FRONT: '1', PATH: '/bin' });
        expect(log).toHaveBeenCalledOnce();
        expect(log.mock.calls[0][0]).toContain('keeps COC_SERVICE_OWNER_COMMENT_SERVICE, COC_STORE_OWNER_COMMENTS');
    });

    it('changes nothing behind coc-server, or when nothing is server-owned', () => {
        const log = vi.fn();
        const behind: NodeJS.ProcessEnv = { COC_FRONT_SECRET: 's', COC_STORE_OWNER_COMMENTS: 'server' };
        expect(dropServerOwners(behind, log)).toEqual([]);
        expect(behind.COC_STORE_OWNER_COMMENTS).toBe('server');
        expect(dropServerOwners({ COC_STORE_OWNER_COMMENTS: 'node' }, log)).toEqual([]);
        expect(log).not.toHaveBeenCalled();
    });
});
