/**
 * The front path with real processes: the real coc-server binary starts the
 * built `dist/server-entry.js` (run by this Node, as Electron-as-Node would)
 * on a temporary data dir; the controller sees it ready through the front,
 * requests carry the front's client address, and quit drains it over stdin
 * and leaves no process behind. `coc serve` started by a coc-server that is
 * then killed stops by itself. Skipped (with the reason) when coc-server or
 * the built server is missing or coc-server is not executable here.
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { gunzipSync } from 'zlib';
import { attachOrStart, findFreePort, probeHealth, restartOnRequest, DEFAULT_HOST, type ServerHandle } from '../src/server-controller';
import { shutdownServer } from '../src/lifecycle';
import { oldServerEnv } from '../src/server-front';

const pkgRoot = path.join(__dirname, '..');
const entry = path.join(pkgRoot, 'dist', 'server-entry.js');

function frontBinary(): string | undefined {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        return (require('@plusplusoneplusplus/coc-native') as { findCocServerBinary(env: NodeJS.ProcessEnv): string | undefined })
            .findCocServerBinary({});
    } catch {
        return undefined;
    }
}

function unavailable(): string | undefined {
    const binary = frontBinary();
    if (!binary) {return 'no coc-server binary (npm run build:native -w packages/coc-native)';}
    try {
        fs.accessSync(binary, fs.constants.X_OK);
    } catch {
        return `${binary} is not executable`;
    }
    for (const built of [entry, path.join(pkgRoot, '..', 'coc', 'dist', 'server', 'index.js')]) {
        if (!fs.existsSync(built)) {return `${path.relative(pkgRoot, built)} is not built`;}
    }
    return undefined;
}

const why = unavailable();
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-desktop-front-'));
let handle: ServerHandle | undefined;

afterAll(async () => {
    try { handle?.child?.kill('SIGKILL'); } catch { /* already gone */ }
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe.skipIf(why !== undefined)(`desktop server through coc-server${why ? ` [skipped: ${why}]` : ''}`, () => {
    it('starts, serves and drains on quit with nothing left running', async () => {
        const output: string[] = [];
        const port = await findFreePort(DEFAULT_HOST, 0);
        handle = await attachOrStart({
            dataDir,
            attachPort: port,
            serverEntryPath: entry,
            frontBinary: frontBinary(),
            onServerOutput: (chunk) => output.push(String(chunk)),
            startTimeoutMs: 90_000,
        });
        expect(handle).toMatchObject({ started: true, port });
        expect(handle.requestShutdown).toBeTypeOf('function');

        const health = await (await fetch(`${handle.url}/api/health`)).json() as { status?: string };
        expect(health.status).toBe('ok');
        // The server reports the front's address, not its private loopback port.
        const runtime = await (await fetch(`${handle.url}/rpc/coc.v1.ServerService/GetServer`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
        })).json() as { server?: { bindAddress?: string } };
        expect(runtime.server?.bindAddress).toBe(DEFAULT_HOST);

        const child = handle.child!;
        const outcome = await shutdownServer(handle, { timeoutMs: 30_000 });
        expect(outcome, output.join('')).toBe('drained');
        expect(child.exitCode, output.join('')).toBe(0);
        expect(await probeHealth(DEFAULT_HOST, port)).toBe(false);
        expect(output.join('')).toContain('[coc-server] ready');
    }, 120_000);

    // Asked of Node and of coc-server, which answers RestartServer itself with its switch on.
    it.each(['node', 'server'])('comes back on the same port, twice, when Restart is answered by %s', async (owner) => {
        const output: string[] = [];
        const options = {
            dataDir: path.join(dataDir, `restart-${owner}`),
            attachPort: await findFreePort(DEFAULT_HOST, 0),
            serverEntryPath: entry,
            frontBinary: frontBinary(),
            env: { COC_SERVICE_OWNER_SERVER_SERVICE: owner },
            onServerOutput: (chunk: string | Buffer) => { output.push(String(chunk)); },
            startTimeoutMs: 90_000,
        };
        const server = handle = await attachOrStart(options);
        const { port } = server;
        let restarts = 0;
        const failures: unknown[] = [];
        restartOnRequest(server, options, { isQuitting: () => false, onRestarted: () => { restarts++; }, onFailed: err => failures.push(err) });
        for (const round of [1, 2]) {
            const before = server.child!;
            const answer = await fetch(`${server.url}/rpc/coc.v1.ServerService/RestartServer`, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
            });
            expect(answer.status, output.join('')).toBe(200);
            await expect.poll(() => restarts + failures.length, { timeout: 90_000 }).toBe(round);
            expect(failures, output.join('')).toEqual([]);
            expect(before.exitCode).toBe(75);
            expect(server.port).toBe(port);
            expect(await probeHealth(DEFAULT_HOST, port)).toBe(true);
        }
        expect(await shutdownServer(server, { timeoutMs: 30_000 }), output.join('')).toBe('drained');
        expect(await probeHealth(DEFAULT_HOST, port)).toBe(false);
    }, 300_000);
});

describe.skipIf(why !== undefined)(`the chats of the last release that kept them in Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    /** Start on `chats`, read every chat, and quit: what was read, and what the servers printed. */
    async function read(chats: string, env: NodeJS.ProcessEnv): Promise<{ chats: Record<string, unknown>; log: string }> {
        const output: string[] = [];
        const server = handle = await attachOrStart({
            dataDir: chats,
            attachPort: await findFreePort(DEFAULT_HOST, 0),
            serverEntryPath: entry,
            frontBinary: frontBinary(),
            env,
            onServerOutput: chunk => { output.push(String(chunk)); },
            startTimeoutMs: 90_000,
        });
        const call = async (method: string, body: object) => {
            const answer = await fetch(`${server.url}/rpc/coc.v1.ChatService/${method}`, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
            });
            expect(answer.status, output.join('')).toBe(200);
            return await answer.json() as Record<string, unknown>;
        };
        const found: Record<string, unknown> = {};
        // 40 older chats and a new one with a second message.
        for (const id of [...Array.from({ length: 40 }, (_, n) => `queue_17977${100_000 + n}-old${n}`), 'queue_1798115818169-hrfju24']) {
            const { chat } = await call('GetChat', { id }) as { chat: { title: string; pinnedAt?: string; archived?: boolean } };
            found[id] = { title: chat.title, pinned: chat.pinnedAt, archived: chat.archived, ...await call('ListMessages', { chatId: id }) };
        }
        expect(await shutdownServer(server, { timeoutMs: 30_000 }), output.join('')).toBe('drained');
        return { chats: found, log: output.join('') };
    }

    it('move by themselves, read the same, and open with the old server again', async () => {
        const chats = path.join(dataDir, 'release');
        fs.mkdirSync(chats);
        const packed = path.join(pkgRoot, '..', 'coc-native', 'rust', 'server', 'tests', 'fixtures', 'release-3.5.91.db.gz');
        fs.writeFileSync(path.join(chats, 'processes.db'), gunzipSync(fs.readFileSync(packed)));
        const backup = path.join(chats, 'processes.db.before-rust');

        const before = await read(chats, oldServerEnv({}));
        expect(before.log).not.toContain('moving the chat database');
        expect(fs.existsSync(backup)).toBe(false);
        expect(JSON.stringify(before.chats)).toContain('検索の並び順');

        const moved = await read(chats, {});
        expect(moved.log).toContain('moving the chat database: done');
        expect(fs.existsSync(backup)).toBe(true);
        expect(moved.chats).toEqual(before.chats);

        expect((await read(chats, oldServerEnv({}))).chats).toEqual(before.chats);
        const again = await read(chats, {});
        expect(again.log).not.toContain('moving the chat database');
        expect(again.chats).toEqual(before.chats);
    }, 480_000);
});

describe.skipIf(why !== undefined)(`coc serve behind a coc-server that is killed${why ? ` [skipped: ${why}]` : ''}`, () => {
    // The second run, the default, has coc-server open the chat database and Node join it.
    it.each(['node', ''])('stops by itself, with COC_STORE_OWNER_SQLITE=%s', async (owner) => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-killed-'));
        const started = path.join(home, 'started');
        const stopped = path.join(home, 'stopped');
        // Runs the real CLI and leaves a file behind when its process exits. It
        // ignores the SIGTERM Linux sends it, so every system tests the same path.
        const cli = path.join(pkgRoot, '..', 'coc', 'dist', 'index.js');
        const wrapper = path.join(home, 'serve.cjs');
        fs.writeFileSync(wrapper, `
            const fs = require('fs');
            fs.writeFileSync(${JSON.stringify(started)}, String(process.pid));
            process.on('exit', code => fs.writeFileSync(${JSON.stringify(stopped)}, String(code)));
            const on = process.on.bind(process);
            on('SIGTERM', () => {});
            process.on = (event, listener) => (event === 'SIGTERM' ? process : on(event, listener));
            require(${JSON.stringify(cli)});
        `);
        const front = spawn(frontBinary()!, [
            '--port', '0', '--node', process.execPath, '--entry', wrapper, '--', '--data-dir', path.join(home, 'data'),
        ], { env: { ...process.env, HOME: home, USERPROFILE: home, COC_STORE_OWNER_SQLITE: owner }, stdio: ['ignore', 'ignore', 'pipe'] });
        let output = '';
        front.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
        try {
            await expect.poll(() => output, { timeout: 90_000 }).toContain('[coc-server] ready');
            expect(fs.existsSync(stopped)).toBe(false);
            front.kill('SIGKILL');
            await expect.poll(() => fs.existsSync(stopped), { timeout: 30_000 }).toBe(true);
        } finally {
            front.kill('SIGKILL');
            if (fs.existsSync(started) && !fs.existsSync(stopped)) {
                try { process.kill(Number(fs.readFileSync(started, 'utf8')), 'SIGKILL'); } catch { /* already gone */ }
            }
            fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        }
    }, 150_000);
});
