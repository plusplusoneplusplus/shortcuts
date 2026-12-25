/**
 * coc-server as the `coc` command itself, with no Node script around it: it
 * finds coc's files, version and skills, opens the dashboard and takes the
 * serve loop for its parent. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFile, spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { everythingInRust } from '../helpers/rust-switches';
import { builtCocServer, rustFrontUnavailable } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();
const SCRIPT = path.resolve(__dirname, '../../dist/index.js');
const windows = process.platform === 'win32';

describe.skipIf(why !== undefined)(`coc without its Node script${why ? ` [skipped: ${why}]` : ''}`, () => {
    let root: string;
    let coc: string;
    const started: ChildProcess[] = [];

    beforeAll(() => {
        root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-command-')));
        for (const folder of ['bin', 'work', 'script', 'alone']) {fs.mkdirSync(path.join(root, folder));}
        coc = path.join(root, 'bin', windows ? 'coc.exe' : 'coc');
        // Windows makes links for administrators only.
        if (windows) {fs.copyFileSync(builtCocServer(), coc);} else {fs.symlinkSync(builtCocServer(), coc);}
        for (const opener of windows ? [] : ['xdg-open', 'open']) {
            fs.writeFileSync(path.join(root, 'bin', opener), `#!/bin/sh\necho "$1" >> '${root}/opened'\n`, { mode: 0o755 });
        }
    });
    afterAll(async () => {
        await Promise.all(started.map(child => child.exitCode !== null || child.signalCode !== null ? undefined : new Promise(resolve => {
            child.once('exit', resolve);
            child.kill('SIGKILL');
        })));
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    function env(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
        const { COC_DATA_DIR: _data, COC_SERVER_ENTRY: _entry, COC_SERVE_RUST_FRONT: _front, ...rest } = process.env;
        const folder = path.join(root, home);
        // A copy is not beside coc's files, a link is.
        return { ...rest, HOME: folder, USERPROFILE: folder, COC_SECRET_STORE: 'file', ...(windows ? { COC_SERVER_ENTRY: SCRIPT } : {}), ...extra };
    }

    function run(file: string, args: string[], home: string, extra?: NodeJS.ProcessEnv): Promise<{ stdout: string; stderr: string; code: number }> {
        return new Promise((resolve, reject) => {
            execFile(file, args, { cwd: path.join(root, 'work'), env: env(home, extra), encoding: 'utf8' }, (error, stdout, stderr) => {
                if (error && typeof error.code !== 'number') {reject(error); return;}
                const plain = (text: string) => text.split(path.join(root, home)).join('<home>');
                resolve({ stdout: plain(stdout), stderr: plain(stderr), code: error ? Number(error.code) : 0 });
            });
        });
    }

    /** `coc serve` with nothing in Node, and what it printed so far. */
    function serve(file: string, args: string[], data: string, extra: NodeJS.ProcessEnv = {}) {
        const child = spawn(file, args, {
            cwd: path.join(root, 'work'),
            env: env('alone', {
                ...everythingInRust(),
                COC_SERVER_WITHOUT_NODE: '1',
                COC_SERVER_NODE: 'no-node-here',
                COC_DATA_DIR: path.join(root, data),
                PATH: [path.join(root, 'bin'), process.env.PATH].join(path.delimiter),
                ...extra,
            }),
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        started.push(child);
        const server = { child, printed: '', ended: new Promise<number | null>(resolve => { child.once('exit', resolve); }) };
        for (const stream of [child.stdout, child.stderr]) {stream.on('data', chunk => { server.printed += String(chunk); });}
        return server;
    }

    async function address(server: { printed: string }): Promise<string> {
        await expect.poll(() => server.printed, { timeout: 60_000, interval: 100 }).toContain('ready, without Node');
        return /listening on (http:\/\/\S+)/.exec(server.printed)![1];
    }

    it('answers as the script does', async () => {
        for (const line of ['--version', '--help', 'skills install-bundled -g', 'skills list -g', 'nonsense']) {
            const words = line.split(' ');
            const [script, alone] = await Promise.all([
                run(process.execPath, [SCRIPT, ...words], 'script', { COC_CLI_OWNER: 'node' }),
                run(coc, words, 'alone'),
            ]);
            expect(alone, line).toEqual(script);
        }
        expect(await run(coc, ['serve'], 'alone', { COC_SERVE_RUST_FRONT: '0' })).toMatchObject({ code: 78, stderr: expect.stringContaining('COC_SERVE_RUST_FRONT') });
    }, 120_000);

    it('serves the dashboard and opens it', async () => {
        const server = serve(coc, ['serve', '--port', '0', ...(windows ? ['--no-open'] : [])], 'data');
        const url = await address(server);
        expect((await fetch(`${url}/api/health`)).status).toBe(200);
        expect(await (await fetch(url)).text()).toContain('<html');
        if (windows) {return;}
        const page = url.replace('127.0.0.1', 'localhost');
        await expect.poll(() => fs.existsSync(path.join(root, 'opened')) && fs.readFileSync(path.join(root, 'opened'), 'utf8')).toBe(`${page}\n`);
        server.child.kill('SIGTERM');
        expect(await server.ended).toBe(0);
    }, 120_000);

    it.skipIf(windows)('asks the serve loop that started it to update', async () => {
        const loop = path.join(root, 'loop.sh');
        fs.writeFileSync(loop, [
            'export COC_SERVE_LOOP_PID=$$',
            'trap "echo asked to update" USR1',
            'coc serve --no-open --port 0 &',
            'server=$!',
            'trap "kill $server" TERM',
            'while kill -0 $server 2>/dev/null; do wait $server; done',
        ].join('\n'));
        const server = serve('bash', [loop], 'looped');
        const url = await address(server);
        const asked = await fetch(`${url}/rpc/coc.v1.ServerService/RestartServer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        expect(asked.status, await asked.text()).toBe(200);
        await expect.poll(() => server.printed).toContain('asked to update');
        server.child.kill('SIGTERM');
        await server.ended;
        expect(server.printed).not.toContain('Could not open browser');
    }, 120_000);
});
