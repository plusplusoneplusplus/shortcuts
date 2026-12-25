/**
 * Smoke a packaged desktop app's server the way the app starts it: through
 * coc-server, the Rust front.
 *
 *   1. The app carries `coc-server.<triple>[.exe]` unpacked from the asar
 *      (`app.asar.unpacked/node_modules/@plusplusoneplusplus/coc-native/
 *      prebuilt/<triple>/`), where the app resolves it, and it runs.
 *   2. Started like the app does (server-controller.ts, server-front.ts): the
 *      app's own executable as Node (`ELECTRON_RUN_AS_NODE=1`) runs the
 *      packaged `server-entry.js` behind coc-server on a free port, with a
 *      scratch data dir and HOME. `/api/health` answers through the front with
 *      both native indexes loaded.
 *   3. The shutdown line on coc-server's stdin drains the server, and
 *      coc-server exits 0.
 *
 * Usage: node scripts/smoke-packaged-coc-server.mjs <electron-builder output dir> <triple>
 *
 * electron-builder leaves the unpacked app beside the installer
 * (`mac-arm64/CoC.app`, `win-unpacked`, `linux-unpacked`).
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PREBUILT = path.join('node_modules', '@plusplusoneplusplus', 'coc-native', 'prebuilt');

/** Every file named `name` under `dir`, at any depth. */
export function findFiles(dir, name, found = []) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {findFiles(full, name, found);} else if (entry.name === name) {found.push(full);}
    }
    return found;
}

/**
 * The packaged app's pieces for `triple`, from the coc-server copy found under
 * `out`: the binary, the app's executable and its `server-entry.js`.
 */
export function packagedApp(out, triple) {
    const windows = triple.startsWith('win32-');
    const name = `coc-server.${triple}${windows ? '.exe' : ''}`;
    const suffix = path.join('app.asar.unpacked', PREBUILT, triple, name);
    const binaries = findFiles(out, name).filter(file => file.endsWith(suffix));
    if (binaries.length !== 1) {
        throw new Error(`expected one packaged ${suffix} under ${out}, found ${binaries.length ? binaries.join(', ') : 'none'}`);
    }
    const binary = binaries[0];
    const resources = binary.slice(0, binary.length - suffix.length - 1);
    const contents = path.dirname(resources);
    const executable = triple.startsWith('darwin-') ? path.join(contents, 'MacOS', 'CoC')
        : windows ? path.join(contents, 'CoC.exe')
            : path.join(contents, 'coc');
    return { binary, executable, entry: path.join(resources, 'app.asar', 'dist', 'server-entry.js'), windows };
}

export function freePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });
}

function run(command, args, options = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
        let output = '';
        child.stdout.on('data', d => { output += d; });
        child.stderr.on('data', d => { output += d; });
        child.once('error', reject);
        child.once('exit', code => resolve({ code, output }));
    });
}

async function smoke(out, triple) {
    const app = packagedApp(out, triple);
    console.log(`coc-server: ${app.binary}\napp: ${app.executable}\nentry: ${app.entry}`);
    if (!app.windows) {fs.accessSync(app.binary, fs.constants.X_OK);}
    fs.accessSync(app.executable);

    const help = await run(app.binary, ['--help']);
    if (help.code !== 0 || !help.output.includes('Usage: coc-server')) {
        throw new Error(`coc-server --help failed (${help.code}):\n${help.output}`);
    }

    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-packaged-smoke-'));
    const home = path.join(scratch, 'home');
    fs.mkdirSync(home, { recursive: true });
    const port = await freePort();
    const env = { ...process.env };
    for (const key of Object.keys(env)) {if (key.startsWith('COC_') || key === 'ELECTRON_RUN_AS_NODE') {delete env[key];}}
    Object.assign(env, {
        HOME: home, USERPROFILE: home,
        ELECTRON_RUN_AS_NODE: '1',
        COC_DESKTOP_HOST: '127.0.0.1',
        COC_DESKTOP_PORT: String(port),
        COC_DESKTOP_DATA_DIR: path.join(home, '.coc'),
        COC_DESKTOP_STDIN_CONTROL: '1',
    });
    const front = spawn(app.binary, [
        '--port', String(port), '--host', '127.0.0.1', '--node', app.executable, '--entry', app.entry,
        '--ready-timeout', '120', '--forward-stdin',
    ], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    front.stdout.on('data', d => { output += d; });
    front.stderr.on('data', d => { output += d; });
    const exited = new Promise(resolve => front.once('exit', code => resolve(code)));
    let code = null;
    front.once('exit', c => { code = c; });

    try {
        const deadline = Date.now() + 180_000;
        let health;
        while (Date.now() < deadline && code === null) {
            try {
                const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(5_000) });
                if (res.ok) { health = await res.json(); break; }
            } catch { /* not up yet */ }
            await new Promise(resolve => setTimeout(resolve, 500));
        }
        if (!health) {throw new Error(`the packaged server never answered /api/health through coc-server (exit ${code})`);}
        if (health.status !== 'ok' || !health.nativeFileIndex?.loaded || !health.nativeNotesIndex?.loaded) {
            throw new Error(`unhealthy packaged server: ${JSON.stringify(health)}`);
        }
        if (!output.includes('[coc-server] ready')) {throw new Error('coc-server never reported ready');}
        console.log(`✓ the packaged server answers through coc-server on ${port} with native indexes loaded`);

        front.stdin.write(`${JSON.stringify({ type: 'shutdown', drain: true })}\n`);
        const exit = await Promise.race([exited, new Promise(resolve => setTimeout(() => resolve('timeout'), 60_000))]);
        if (exit !== 0) {throw new Error(`coc-server did not drain and exit 0 (got ${exit})`);}
        console.log('✓ the shutdown request on stdin drained the server and coc-server exited 0');
    } catch (error) {
        console.error(output);
        front.kill('SIGKILL');
        throw error;
    } finally {
        fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const [out, triple] = process.argv.slice(2);
    if (!out || !triple) {
        console.error('usage: smoke-packaged-coc-server.mjs <electron-builder output dir> <triple>');
        process.exit(2);
    }
    smoke(out, triple).catch(error => {
        console.error(`::error::${error.message}`);
        process.exit(1);
    });
}
