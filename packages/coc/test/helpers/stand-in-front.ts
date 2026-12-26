/**
 * A coc-server whose Node server is the test process itself. No import from
 * coc's sources, so the Playwright fixtures, which run the built server, can
 * use it too.
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { cocServerBinaryCandidates } from '@plusplusoneplusplus/coc-native';
import { defaultsInNode } from './rust-switches';

const RUST_TARGET = path.resolve(__dirname, '../../../coc-native/rust/target');
const EXE = process.platform === 'win32' ? '.exe' : '';

/** The file changed last, so an old build never hides a new one. */
export function newestFile(candidates: readonly string[]): string | undefined {
    return candidates.filter(file => fs.existsSync(file))
        .map(file => ({ file, changed: fs.statSync(file).mtimeMs }))
        .sort((a, b) => b.changed - a.changed)[0]?.file;
}

/** `COC_SERVER_BIN`, else the newest build: `cargo build`'s, or `npm run build:native`'s in packages/coc-native. */
export function findCocServerBinary(): string | undefined {
    const fromEnv = process.env.COC_SERVER_BIN?.trim();
    if (fromEnv) {return fs.existsSync(fromEnv) ? fromEnv : undefined;}
    const cargo = ['debug', 'release'].map(profile => path.join(RUST_TARGET, profile, `coc-server${EXE}`));
    return newestFile([...cargo, ...cocServerBinaryCandidates()]);
}

/** A running coc-server, and what its Node server needs to join it. */
export interface FrontProcess {
    /** Where clients reach it, once it has a Node server. */
    readonly url: string;
    /** Its internal channel. */
    readonly port: number;
    readonly secret: string;
    /** What coc-server has printed. */
    log(): string;
    close(): Promise<void>;
}

/**
 * Start coc-server with a Node child that only passes on the channel's port and
 * secret. It owns only what `env` says, since this process has no defaults.
 */
export async function spawnFrontBesideStandIn(binary: string, env: Record<string, string>): Promise<FrontProcess> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-stand-in-front-'));
    const [entry, found] = [path.join(dir, 'entry.mjs'), path.join(dir, 'env.json')];
    fs.writeFileSync(entry, `import { renameSync, writeFileSync } from 'node:fs';
const { COC_FRONT_INTERNAL_PORT: port, COC_FRONT_SECRET: secret } = process.env;
writeFileSync(${JSON.stringify(`${found}.new`)}, JSON.stringify({ port: Number(port), secret }), { mode: 0o600 });
renameSync(${JSON.stringify(`${found}.new`)}, ${JSON.stringify(found)});
setInterval(() => {}, 1000);
`);
    const server = spawn(binary, ['--port', '0', '--node', process.execPath, '--entry', entry, '--'], {
        stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, COC_SERVER_WITHOUT_NODE: '0', ...defaultsInNode(), ...env },
    });
    let [stderr, url] = ['', undefined as string | undefined];
    server.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk;
        url ??= /\[coc-server\] listening on (http:\/\/\S+)\r?\n/.exec(stderr)?.[1];
    });
    const close = async () => {
        if (server.exitCode === null && server.signalCode === null) {
            const exited = new Promise(resolve => server.once('exit', resolve));
            server.kill();
            await exited;
        }
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    };
    for (const deadline = Date.now() + 20_000; !url || !fs.existsSync(found);) {
        if (Date.now() > deadline || server.exitCode !== null) {
            await close();
            throw new Error(`coc-server did not start its Node child in time:\n${stderr}`);
        }
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    const config = JSON.parse(fs.readFileSync(found, 'utf-8')) as { port: number; secret: string };
    return { url, ...config, log: () => stderr, close };
}
