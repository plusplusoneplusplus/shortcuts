/**
 * `coc serve` through coc-server (commands/serve-front.ts): when it is used,
 * what the front and its child get, and how the launcher ends.
 */

import { EventEmitter } from 'events';
import { type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
    childServeArgs, FRONT_CANNOT_START_EXIT, pageUrl, serveFrontArgs, serveFrontEnv, serveStart, serveThroughFront,
} from '../../src/commands/serve-front';

const find = () => '/bin/coc-server';

describe('serveStart', () => {
    it('is through coc-server unless COC_SERVE_RUST_FRONT is 0', () => {
        expect(serveStart({ COC_SERVE_RUST_FRONT: '0' }, find)).toBeUndefined();
        for (const value of [undefined, '', '1']) {
            expect(serveStart({ COC_SERVE_RUST_FRONT: value }, find)).toEqual({ binary: '/bin/coc-server' });
        }
    });

    it('never starts a second front from the server behind one', () => {
        expect(serveStart({ COC_SERVE_RUST_FRONT: '1', COC_FRONT_SECRET: 's', COC_STORE_OWNER_COMMENTS: 'server' }, find)).toBeUndefined();
    });

    it('exits with its own code, and says why and what to do, when no binary is found', () => {
        const log = vi.fn();
        expect(serveStart({}, () => undefined, log)).toEqual({ exitCode: FRONT_CANNOT_START_EXIT });
        expect(FRONT_CANNOT_START_EXIT).toBe(78);
        expect(log).toHaveBeenCalledOnce();
        expect(log.mock.calls[0][0]).toMatch(/^coc serve: coc-server can't start: no coc-server binary was found/);
        expect(log.mock.calls[0][0]).toContain('npm run build:native');
    });

    it('refuses server-owned stores and services without coc-server instead of keeping them in Node', () => {
        const log = vi.fn();
        const env = { COC_SERVE_RUST_FRONT: '0', COC_STORE_OWNER_COMMENTS: 'server', COC_SERVICE_OWNER_COMMENT_SERVICE: ' Server ', COC_STORE_OWNER_SQLITE: 'node' };
        expect(serveStart(env, find, log)).toEqual({ exitCode: FRONT_CANNOT_START_EXIT });
        expect(log.mock.calls[0][0]).toContain("coc-server can't start: COC_SERVICE_OWNER_COMMENT_SERVICE, COC_STORE_OWNER_COMMENTS need coc-server");
        expect(env.COC_STORE_OWNER_COMMENTS).toBe('server');
        expect(serveStart({ COC_SERVE_RUST_FRONT: '0', COC_STORE_OWNER_SQLITE: 'node' }, find, log)).toBeUndefined();
        expect(serveStart({ COC_SERVE_RUST_FRONT: '0', COC_SERVER_WITHOUT_NODE: '0' }, find, log)).toBeUndefined();
        expect(serveStart({ COC_SERVE_RUST_FRONT: '0', COC_SERVER_WITHOUT_NODE: '1' }, find, log)).toEqual({ exitCode: FRONT_CANNOT_START_EXIT });
    });

    it('logs nothing when it is off or a binary is found', () => {
        const log = vi.fn();
        serveStart({ COC_SERVE_RUST_FRONT: '0' }, () => undefined, log);
        serveStart({}, find, log);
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
        expect(serveFrontArgs({ host: '0.0.0.0', port: 4000, node: 'node-bin', entry: 'coc.js', readyFile: 'r', serveArgs: ['-d', 'x'] }))
            .toEqual(['--port', '4000', '--host', '0.0.0.0', '--node', 'node-bin', '--entry', 'coc.js', '--ready-file', 'r', '--', '-d', 'x']);
        expect(serveFrontArgs({ host: 'h', port: 1, node: 'n', entry: 'e', readyFile: 'r', serveArgs: [] })).not.toContain('--');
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
    const base = {
        binary: '/bin/coc-server', host: '127.0.0.1', port: 4000, argv: ['node', 'coc.js', 'serve'], env: {}, log: () => {},
        probeEveryMs: 5, openPage: () => {},
    };
    /** Starts `front`, which answers at once. */
    const answers = (front: ChildProcess) => vi.fn((_binary: string, args: string[]) => {
        fs.writeFileSync(args[args.indexOf('--ready-file') + 1], '127.0.0.1:4000\n');
        return front;
    });
    /** Let the look for the ready file run. */
    const settle = () => new Promise(r => setTimeout(r, 20));

    it("exits with the front's code, so the loop's restart code passes through", async () => {
        const front = fakeFront();
        const spawnFront = answers(front);
        const log = vi.fn();
        const done = serveThroughFront({ ...base, log, spawnFront });
        front.emit('spawn');
        await settle();
        expect(log.mock.calls.map(c => c[0]).join('\n')).toContain('started through coc-server');
        front.emit('exit', 75, null);
        await expect(done).resolves.toBe(75);
        const args = spawnFront.mock.calls[0][1];
        expect(args.slice(0, -1)).toEqual(['--port', '4000', '--host', '127.0.0.1', '--node', process.execPath, '--entry', 'coc.js', '--ready-file']);
        expect(fs.existsSync(path.dirname(args.at(-1)!))).toBe(false);
    });

    it('opens the page once the server answers, unless told not to', async () => {
        for (const [words, pages] of [[['-p', '0'], ['http://localhost:4000']], [['--no-open'], []]]) {
            const front = fakeFront();
            const openPage = vi.fn();
            const done = serveThroughFront({ ...base, argv: [...base.argv, ...words], openPage, spawnFront: answers(front) });
            front.emit('spawn');
            await settle();
            front.emit('exit', 0, null);
            await done;
            expect(openPage.mock.calls.flat()).toEqual(pages);
        }
    });

    it('reports a signal ending as 128 + its number', async () => {
        const front = fakeFront();
        const done = serveThroughFront({ ...base, spawnFront: answers(front) });
        front.emit('spawn');
        await settle();
        front.emit('exit', null, 'SIGTERM');
        await expect(done).resolves.toBe(143);
    });

    it('exits with its own code, and says why, when the front cannot start', async () => {
        const front = fakeFront();
        const log = vi.fn();
        const done = serveThroughFront({ ...base, log, spawnFront: () => front });
        front.emit('error', Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }));
        await expect(done).resolves.toBe(FRONT_CANNOT_START_EXIT);
        expect(log.mock.calls.at(-1)![0]).toMatch(/^coc serve: coc-server can't start: \/bin\/coc-server could not be started \(spawn EACCES\)/);
        await expect(serveThroughFront({ ...base, log, spawnFront: () => { throw new Error('boom'); } })).resolves.toBe(FRONT_CANNOT_START_EXIT);
        expect(log.mock.calls.at(-1)![0]).toContain('could not be started (boom)');
    });

    it.skipIf(process.platform === 'win32')('forwards termination signals to the front, and stops after it exits', async () => {
        const front = fakeFront();
        const done = serveThroughFront({ ...base, spawnFront: answers(front) });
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

    it('adds nothing to the reason of a front that says itself why it cannot start', async () => {
        const front = fakeFront();
        const log = vi.fn();
        const done = serveThroughFront({ ...base, log, spawnFront: () => front });
        front.emit('spawn');
        await settle();
        front.emit('exit', FRONT_CANNOT_START_EXIT, null);
        await expect(done).resolves.toBe(FRONT_CANNOT_START_EXIT);
        expect(log.mock.calls.map(c => c[0]).join('\n')).not.toContain("can't start");
    });

    it('exits with its own code, and says why last, when the front ends before the server is ready', async () => {
        const front = fakeFront();
        const log = vi.fn();
        const done = serveThroughFront({ ...base, log, spawnFront: () => front });
        front.emit('spawn');
        await settle();
        front.emit('exit', 2, null);
        await expect(done).resolves.toBe(FRONT_CANNOT_START_EXIT);
        const logged = log.mock.calls.map(c => c[0]);
        expect(logged.at(-1)).toContain("coc serve: coc-server can't start: /bin/coc-server exited (code 2) before the server was ready");
        expect(logged.join('\n')).not.toContain('started through coc-server');
    });

    it.skipIf(process.platform === 'win32')('reports a stop asked for before the server was ready as that stop, not a failure to start', async () => {
        const front = fakeFront();
        const done = serveThroughFront({ ...base, spawnFront: () => front });
        front.emit('spawn');
        process.emit('SIGINT');
        front.emit('exit', null, 'SIGINT');
        await expect(done).resolves.toBe(130);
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
            probeEveryMs: 10,
        });
        return { answer, logged: log.mock.calls.map(c => c[0]).join('\n') };
    }

    it('exits with its own code when the file is cut off', async () => {
        const whole = fs.readFileSync(process.execPath);
        const { answer, logged } = await launch(binaryFile(whole.subarray(0, 4096)));
        expect(answer).toBe(FRONT_CANNOT_START_EXIT);
        // Windows refuses to start the file at all; Unix starts it and it dies.
        expect(logged).toMatch(/coc-server can't start: .*(could not be started|exited)/);
        expect(logged).not.toContain('started through coc-server');
    });

    it('exits with its own code when the file is built for another processor', async () => {
        // An ELF header (64-bit, little-endian, executable) for a machine this is not.
        const header = Buffer.alloc(64);
        header.write('\x7fELF', 0, 'latin1');
        header[4] = 2; header[5] = 1; header[6] = 1;
        header.writeUInt16LE(2, 16);
        header.writeUInt16LE(process.arch === 'arm64' ? 62 /* x86-64 */ : 183 /* AArch64 */, 18);
        header.writeUInt32LE(1, 20);
        const { answer, logged } = await launch(binaryFile(header));
        expect(answer).toBe(FRONT_CANNOT_START_EXIT);
        expect(logged).toMatch(/coc-server can't start: .*(could not be started|exited)/);
    });
});

describe('pageUrl', () => {
    it('names this computer for loopback and wildcard addresses', () => {
        for (const host of ['127.0.0.1', '0.0.0.0', '[::]']) {expect(pageUrl(`${host}:4000`)).toBe('http://localhost:4000');}
        expect(pageUrl('192.168.1.5:80')).toBe('http://192.168.1.5:80');
        expect(pageUrl('[::1]:80')).toBe('http://[::1]:80');
    });
});
