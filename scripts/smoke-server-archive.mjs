/**
 * Try a server archive (`build-server-archive.mjs`) as somebody without Node
 * would: unpack it, put `coc` on the PATH and serve, with every folder that has
 * a `node` taken off the PATH and nothing of this computer's CoC in reach.
 *
 *   1. `coc update` puts the archive beside an older version, here itself, and
 *      switches to it; what follows runs from there (not on Windows).
 *   2. `coc --version` is the archive's version, and `coc skills` has the
 *      bundled skills.
 *   3. The agents' programs start, and a canvas extension on this computer's Node
 *      loads the Copilot SDK.
 *   4. `coc tool-script` runs an agent's script without Node.
 *   5. `coc serve` answers `/api/health`, serves the dashboard, its script and
 *      the chats, and ends with 0 when asked to stop (Unix; Windows has no such signal).
 *
 * Usage: node scripts/smoke-server-archive.mjs <archive>
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const windows = process.platform === 'win32';
const exe = windows ? '.exe' : '';

function check(ok, message) {
    if (!ok) {throw new Error(message);}
    console.log(`✓ ${message}`);
}

/** This environment without CoC's variables, any Node, or this user's home. */
function cleanEnv(home, bin) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(COC_|NODE|npm_|PATH$)/i.test(name)));
    const folders = (process.env.PATH ?? '').split(path.delimiter).filter(dir => dir && !fs.existsSync(path.join(dir, `node${exe}`)));
    return { ...env, HOME: home, USERPROFILE: home, PATH: [bin, ...folders].join(path.delimiter) };
}

/** Run `code` as `run_tool_script` does, and give back its last message. */
async function toolScript(coc, env, cwd, code) {
    const worker = new URL('../packages/coc-native/rust/core/src/tool_script/worker.js', import.meta.url);
    const start = { source: fs.readFileSync(worker, 'utf8'), workerData: { code, toolNames: [] }, maxOldGenerationSizeMb: 256 };
    const engine = spawn(coc, ['tool-script'], { cwd, env, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, timeout: 60_000 });
    engine.stdin.write(`${JSON.stringify(start)}\n`);
    let output = '';
    for await (const data of engine.stdout) {
        output += data;
        if (output.includes('\n')) {engine.stdin.end();}
    }
    return output && JSON.parse(output);
}

async function serve(coc, env, cwd) {
    const server = spawn(coc, ['serve', '--no-open', '--port', '0'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    for (const stream of [server.stdout, server.stderr]) {stream.on('data', data => { output += data; });}
    const ended = new Promise(resolve => { server.once('exit', resolve); });
    try {
        const deadline = Date.now() + 120_000;
        while (!output.includes('[coc-server] ready, without Node')) {
            if (server.exitCode !== null || Date.now() > deadline) {throw new Error('coc serve never got ready');}
            await new Promise(resolve => { setTimeout(resolve, 200); });
        }
        const url = /listening on (http:\/\/\S+)/.exec(output)[1];
        const get = async file => {
            const answer = await fetch(new URL(file, url));
            if (!answer.ok) {throw new Error(`${file} answered ${answer.status}`);}
            return answer.text();
        };
        check(JSON.parse(await get('/api/health')).status === 'ok', 'the server is healthy');
        const script = /<script[^>]*\ssrc="(\/[^"/][^"]*)"/.exec(await get('/'))?.[1];
        check(script && (await get(script)).length > 100_000, 'the dashboard and its script are served');
        const chats = await fetch(new URL('/rpc/coc.v1.ChatService/ListChats', url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        check(chats.ok, 'the chats are served');
        if (windows) {return;}
        server.kill('SIGTERM');
        const code = await Promise.race([ended, new Promise(resolve => { setTimeout(resolve, 60_000, 'nothing'); })]);
        check(code === 0, 'the server stops when asked');
    } catch (error) {
        console.error(output);
        throw error;
    } finally {
        server.kill('SIGKILL');
        await ended;
    }
}

async function smoke(archive) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-server-archive-')));
    try {
        for (const folder of ['home', 'bin', 'work']) {fs.mkdirSync(path.join(root, folder));}
        // Git Bash's tar takes a drive in a path for another computer.
        execFileSync('tar', ['-xzf', '-'], { cwd: root, input: fs.readFileSync(archive), stdio: ['pipe', 'inherit', 'inherit'] });
        const name = path.basename(archive, '.tar.gz');
        const folder = path.join(root, name);
        let coc = path.join(folder, `coc${exe}`);
        const env = cleanEnv(path.join(root, 'home'), path.join(root, 'bin'));
        const cwd = path.join(root, 'work');
        const run = (program, ...words) => execFileSync(program, words, { cwd, env, encoding: 'utf8', timeout: 60_000 }).trim();
        if (!windows) {
            coc = path.join(root, 'bin/coc');
            fs.symlinkSync('../current/coc', coc);
            fs.renameSync(folder, path.join(root, 'older'));
            fs.symlinkSync('older', path.join(root, 'current'));
            const hash = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
            execFileSync(coc, ['update', archive, '--sha256', hash], { cwd, env, timeout: 300_000, stdio: 'inherit' });
            check(fs.readlinkSync(path.join(root, 'current')) === name && fs.existsSync(path.join(root, 'older/coc')), 'coc update switches to the archive');
        }

        const version = run(coc, '--version');
        check(version !== '' && name.startsWith(`coc-server-${version}-`), `coc --version is ${version}`);
        check(run(coc, 'skills', 'install-bundled', '-g').includes('Installed: '), 'the bundled skills install');
        const files = fs.readdirSync(folder, { recursive: true }).map(String);
        // Copilot's has no --version; what it says about that shows that it runs.
        for (const [agent, says] of [['claude', /\d+\.\d+/], ['codex', /\d+\.\d+/], ['copilot-runtime', /copilot-runtime: /]]) {
            const file = files.find(name => path.basename(name) === `${agent}${exe}` && fs.statSync(path.join(folder, name)).isFile());
            const ran = file && spawnSync(path.join(folder, file), ['--version'], { cwd, env, encoding: 'utf8', timeout: 60_000 });
            check(ran && says.test(ran.stdout + ran.stderr), `${agent} starts`);
        }
        const extension = path.join(cwd, 'extension.mjs');
        fs.writeFileSync(extension, "import { joinSession } from '@github/copilot-sdk/extension';\nimport '@coc/canvas-extension-tools';\nconsole.log(typeof joinSession);\n");
        const resolver = path.join(folder, files.find(name => path.basename(name) === 'coc-sdk-resolver.mjs'));
        check(run(process.execPath, '--import', pathToFileURL(resolver).href, extension) === 'function', 'a canvas extension loads the Copilot SDK');
        check((await toolScript(coc, env, cwd, 'return 6 * 7;')).value === '42', 'a tool script runs without Node');
        await serve(coc, env, cwd);
    } finally {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    }
}

const [archive] = process.argv.slice(2);
if (!archive) {
    console.error('usage: smoke-server-archive.mjs <archive>');
    process.exit(2);
}
smoke(path.resolve(archive)).catch(error => {
    console.error(`::error::${error.message}`);
    process.exit(1);
});
