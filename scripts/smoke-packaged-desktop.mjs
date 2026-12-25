/**
 * Start a packaged desktop app whose server has no Node (`COC_SERVER_WITHOUT_NODE=1`)
 * and use it a little, with a home folder of its own:
 *
 *   1. The app starts its server, which is ready without Node, and its window
 *      shows the dashboard.
 *   2. The server answers for itself and for the chats, and has the language
 *      servers' files on disk, as coc-server can't read inside `app.asar`.
 *   3. A restart as from Admin: the app starts the server again.
 *   4. The app quits, and its server with it.
 *
 * Usage: node scripts/smoke-packaged-desktop.mjs <electron-builder output dir> <triple>
 * Package it with `-c.extraMetadata.version=999.0.0`: on macOS the app stands still
 * while its dialog about an update is open.
 * On Linux it needs a display (`xvfb-run`). No CoC server may run on port 4000,
 * or the app would use that one. `smoke-packaged-coc-server.mjs` tries the server alone.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { freePort, packagedApp } from './smoke-packaged-coc-server.mjs';

const LIMIT_MS = 180_000;
const LANGUAGE_SERVER_FILES = ['typescript-language-server/lib/cli.mjs', 'pyright/langserver.index.js'];

function check(ok, message) {
    if (!ok) {throw new Error(message);}
    console.log(`✓ ${message}`);
}

/** The first answer of `probe` that is one; an error of `probe` is no answer yet. */
async function until(what, probe, stopped = () => false) {
    const deadline = Date.now() + LIMIT_MS;
    let error;
    while (Date.now() < deadline) {
        const answer = await Promise.resolve().then(probe).catch(e => { error = e; });
        if (answer) {return answer;}
        if (stopped()) {throw new Error(`the app ended before ${what}`);}
        await new Promise(resolve => { setTimeout(resolve, 300); });
    }
    throw new Error(`timed out before ${what} (${error?.message ?? 'no answer'})`);
}

/** One DevTools call. */
function devtools(url, method, params = {}) {
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(url);
        const timer = setTimeout(() => { socket.close(); reject(new Error(`${method} timed out`)); }, 10_000);
        socket.onopen = () => socket.send(JSON.stringify({ id: 1, method, params }));
        socket.onmessage = event => {
            const answer = JSON.parse(String(event.data));
            if (answer.id !== 1) {return;}
            clearTimeout(timer);
            socket.close();
            resolve(answer.result);
        };
        socket.onerror = () => { clearTimeout(timer); reject(new Error(`${method}: no connection`)); };
    });
}

async function json(url, init) {
    const answer = await fetch(url, { signal: AbortSignal.timeout(10_000), ...init });
    if (!answer.ok) {throw new Error(`${url} answered ${answer.status}: ${await answer.text()}`);}
    return answer.json();
}

const call = (server, method) => json(`${server}/rpc/coc.v1.${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
});

const answers = server => json(`${server}/api/health`).then(() => true, () => false);

function endTree(app) {
    if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(app.pid), '/T', '/F'], { windowsHide: true });
        return;
    }
    try { process.kill(-app.pid, 'SIGKILL'); } catch { /* it has ended */ }
}

async function smoke(out, triple) {
    const { executable, binary } = packagedApp(out, triple);
    const unpacked = binary.slice(0, binary.indexOf('app.asar.unpacked') + 'app.asar.unpacked'.length);
    for (const file of LANGUAGE_SERVER_FILES) {fs.accessSync(path.join(unpacked, 'node_modules', file));}
    if (await answers('http://127.0.0.1:4000')) {throw new Error('a CoC server runs on port 4000: the app would use it');}

    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-packaged-desktop-')));
    const [home, logs, profile] = ['home', 'logs', 'profile'].map(name => path.join(root, name));
    for (const folder of [path.join(home, '.coc'), logs, profile]) {fs.mkdirSync(folder, { recursive: true });}
    // Else a dialog about missing agents waits for a click.
    fs.writeFileSync(path.join(home, '.coc', 'desktop-preflight.json'), JSON.stringify({ guidanceShown: true }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(COC_|ELECTRON_RUN_AS_NODE$)/i.test(name)));
    const debugPort = await freePort();
    const app = spawn(path.resolve(executable), [
        ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
        `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`, '--remote-allow-origins=*',
    ], {
        env: { ...env, HOME: home, USERPROFILE: home, COC_DESKTOP_LOG_DIR: logs, COC_SERVER_WITHOUT_NODE: '1' },
        cwd: root, stdio: 'ignore', detached: process.platform !== 'win32',
    });
    const ended = new Promise(resolve => { app.once('exit', code => resolve(code ?? 'a signal')); });
    let over = false;
    void ended.then(() => { over = true; });
    const log = () => fs.readdirSync(logs).filter(name => name.endsWith('.log')).map(name => fs.readFileSync(path.join(logs, name), 'utf8')).join('\n');
    try {
        const started = await until('its server started', () => /\[coc-desktop\] server (started|attached) .* at (http:\S+)/.exec(log()), () => over);
        const server = started[2];
        check(started[1] === 'started', `the app started its server at ${server}`);
        check(log().includes('[coc-server] ready, without Node'), 'the server has no Node server');

        const text = await until('its window showed the dashboard', async () => {
            const pages = await json(`http://127.0.0.1:${debugPort}/json/list`);
            const page = pages.find(({ type, url }) => type === 'page' && url.startsWith(server));
            const expression = "document.getElementById('app-root')?.childElementCount ? document.body.innerText : ''";
            return (await devtools(page.webSocketDebuggerUrl, 'Runtime.evaluate', { expression, returnByValue: true })).result.value;
        }, () => over);
        check(text.trim() !== '', 'the window shows the dashboard');

        const before = (await call(server, 'ServerService/GetServer')).server;
        check(before.identity && await call(server, 'ChatService/ListChats'), 'the server answers for itself and the chats');

        await call(server, 'ServerService/RestartServer');
        await until('its server came back', () => log().includes('[coc-desktop] server restarted at'), () => over);
        const after = (await call(server, 'ServerService/GetServer')).server;
        check(after.identity === before.identity && after.startedAt !== before.startedAt, 'the app starts the server again after a restart');

        const { webSocketDebuggerUrl } = await json(`http://127.0.0.1:${debugPort}/json/version`);
        // The connection ends with the app, before an answer.
        await devtools(webSocketDebuggerUrl, 'Browser.close').catch(() => {});
        await until('it quit', () => over);
        check((await ended) === 0 && !(await answers(server)), 'the app quits, and its server with it');
    } catch (error) {
        console.error(log());
        throw error;
    } finally {
        endTree(app);
        await ended;
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    }
}

const [out, triple] = process.argv.slice(2);
if (!out || !triple) {
    console.error('usage: smoke-packaged-desktop.mjs <electron-builder output dir> <triple>');
    process.exit(2);
}
smoke(out, triple).catch(error => {
    console.error(`::error::${error.message}`);
    process.exit(1);
});
