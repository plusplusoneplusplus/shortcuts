/**
 * Targets for the Connect API conformance suite.
 *
 * The suite talks to a server only through the public Connect API, so the
 * same tests can check any implementation. By default it starts this
 * package's Node server on a temporary data directory. Set
 * COC_CONFORMANCE_URL to run it against a server that is already running
 * instead (for example the Rust server while it is being built); the tests
 * then only create state they clean up themselves.
 *
 * COC_CONFORMANCE_TARGET picks the servers the suite starts, as a comma
 * list: `node` (the default), `mock`, the coc-api mock server that serves
 * every service from in-memory fixtures, and `rust-front`, the Rust
 * `coc-server` binary proxying to a `coc serve` child it spawns from
 * packages/coc/dist (see packages/coc-native/rust/server). Checks a target
 * can't meet carry a per-target skip with its reason (see {@link TargetGaps}).
 */
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import type { DescService } from '@bufbuild/protobuf';
import type { Client } from '@connectrpc/connect';
import { createCocClient, createCocTransport, ProjectService, startMockCocServer } from '@plusplusoneplusplus/coc-api';
import { cocServerBinaryCandidates, InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import { setFrontSecret } from '../../src/server/front';
import { createFrontEventHandler, type FrontRegistration } from '../../src/server/front-events';
import { createExecutionServer } from '../../src/server/index';

export interface ConformanceTarget {
    /** Shown in test names. */
    readonly name: string;
    readonly baseUrl: string;
    /** True when the suite started the server and owns its data directory. */
    readonly isolated: boolean;
    client<S extends DescService>(service: S): Client<S>;
    /**
     * Makes a folder on this machine known to the server as a repo
     * (ProjectService.CreateRepo) and answers its repo id; unset when the
     * server can't reach this machine's folders.
     */
    addRepo?(rootPath: string, name: string): Promise<AddedRepo>;
    close(): Promise<void>;
}

export interface AddedRepo {
    readonly id: string;
    remove(): Promise<void>;
}

/**
 * Checks a target can't meet, each with the reason. A test that needs one of
 * these is skipped for that target only, and its name says why.
 */
export interface TargetGaps {
    /** It has no real git: GitService answers from fixtures, so no temp repo can be added. */
    realGit?: string;
    /** Known differences from the Node server, by check; see the test that uses each key. */
    diverges?: Record<string, string>;
}

export interface TargetFactory {
    readonly name: string;
    readonly gaps?: TargetGaps;
    start(): Promise<ConformanceTarget>;
}

function target(name: string, baseUrl: string, isolated: boolean, close: () => Promise<void>, extra: Partial<ConformanceTarget> = {}): ConformanceTarget {
    const transport = createCocTransport({ baseUrl });
    return { name, baseUrl, isolated, client: service => createCocClient(service, transport), close, ...extra };
}

/** Registers a folder with ProjectService.CreateRepo and forgets it with DeleteRepo. */
export function rpcAddRepo(baseUrl: string): NonNullable<ConformanceTarget['addRepo']> {
    const projects = createCocClient(ProjectService, createCocTransport({ baseUrl }));
    return async (rootPath, name) => {
        const { repo } = await projects.createRepo({ rootPath, name });
        if (!repo?.id) {throw new Error(`CreateRepo for ${rootPath} answered no repo id`);}
        return { id: repo.id, remove: async () => { await projects.deleteRepo({ id: repo.id }); } };
    };
}

const nodeServer: TargetFactory = {
    name: 'node server',
    async start() {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-'));
        const server = await createExecutionServer({
            port: 0,
            host: '127.0.0.1',
            dataDir,
            queue: { autoStart: false },
            fileConfig: {
                queue: { autoStart: false },
                terminal: { enabled: false },
                skills: { autoUpdate: false, defaultSkills: [] },
            },
        } as Parameters<typeof createExecutionServer>[0]);
        return target('node server', server.url, true, async () => {
            await server.close();
            fs.rmSync(dataDir, { recursive: true, force: true });
        }, { addRepo: rpcAddRepo(server.url) });
    },
};

/**
 * The coc-api mock server. Its state is seeded fixtures, not an empty data
 * directory, so it counts as not isolated: tests only rely on what they create.
 */
const mockServer: TargetFactory = {
    name: 'mock server',
    gaps: {
        realGit: 'the mock serves git from in-memory fixtures, not from the folder a repo was created on',
        diverges: {
            // By design: the mock has no network, no real identity, and serves dev pages from any origin.
            corsLoopbackOnly: 'by design: the mock answers CORS for any origin and allows any request header',
            remoteHealthProbe: 'by design: the mock probes nothing; a server is offline only when its address contains "offline"',
            serverIdentity: 'mock fixture: GetServer answers version "mock" and identity "mock-server", not a semver and a UUID',
        },
    },
    async start() {
        const server = await startMockCocServer({ port: 0, replyDelayMs: 0 });
        return target('mock server', server.url, false, () => server.close());
    },
};

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const EXE = process.platform === 'win32' ? '.exe' : '';

/** The file changed last, so an old build never hides a new one. */
export function newestFile(candidates: readonly string[]): string | undefined {
    return candidates.filter(file => fs.existsSync(file))
        .map(file => ({ file, changed: fs.statSync(file).mtimeMs }))
        .sort((a, b) => b.changed - a.changed)[0]?.file;
}

/** `COC_SERVER_BIN`, else the newest build: `cargo build`'s, or `npm run build:native`'s in packages/coc-native. */
function findCocServerBinary(): string | undefined {
    const fromEnv = process.env.COC_SERVER_BIN?.trim();
    if (fromEnv) {return fs.existsSync(fromEnv) ? fromEnv : undefined;}
    const cargo = ['debug', 'release'].map(profile => path.join(REPO_ROOT, 'packages', 'coc-native', 'rust', 'target', profile, `coc-server${EXE}`));
    return newestFile([...cargo, ...cocServerBinaryCandidates()]);
}

export const COC_ENTRY = path.join(REPO_ROOT, 'packages', 'coc', 'dist', 'index.js');

/** The coc-server to test, or an error that says what to build. */
export function builtCocServer(): string {
    const binary = findCocServerBinary();
    if (!binary) {
        throw new Error('rust-front: the coc-server binary is not built (npm run build:native:core -w packages/coc-native, or cargo build --manifest-path packages/coc-native/rust/Cargo.toml -p coc-server), or COC_SERVER_BIN names no file');
    }
    if (!fs.existsSync(COC_ENTRY)) {throw new Error('rust-front: packages/coc/dist/index.js is not built (npm run build -w packages/coc)');}
    return binary;
}

function targetNames(): string[] {
    return (process.env.COC_CONFORMANCE_TARGET ?? 'node').split(',').map(n => n.trim().toLowerCase()).filter(Boolean);
}

/**
 * Why a test of the Rust front is skipped, or undefined when it runs. Throws
 * when COC_CONFORMANCE_TARGET asks for `rust-front` and it is not built: a run
 * that skips what it was asked to check would look like a pass.
 */
export function rustFrontUnavailable(): string | undefined {
    if (!targetNames().includes('rust-front')) {return 'COC_CONFORMANCE_TARGET does not include rust-front';}
    builtCocServer();
    return undefined;
}

/** A coc-server whose Node server is this test process, on the internal channel. */
export interface StandInFront {
    channel: InternalChannelClient;
    /** Where clients reach it, once it has a Node server (`serveEvents`). */
    url: string;
    /** Take the events coc-server sends its Node server; until then it sends none. */
    serveEvents(registrations: readonly FrontRegistration[]): Promise<void>;
    close(): Promise<void>;
}

/** Start one with a Node child that only passes on the channel's port and secret. */
export async function startFrontBesideStandIn(env: Record<string, string>): Promise<StandInFront> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-stand-in-front-'));
    const [entry, found] = [path.join(dir, 'entry.mjs'), path.join(dir, 'env.json')];
    fs.writeFileSync(entry, `import { renameSync, writeFileSync } from 'node:fs';
const { COC_FRONT_INTERNAL_PORT: port, COC_FRONT_SECRET: secret } = process.env;
writeFileSync(${JSON.stringify(`${found}.new`)}, JSON.stringify({ port: Number(port), secret }), { mode: 0o600 });
renameSync(${JSON.stringify(`${found}.new`)}, ${JSON.stringify(found)});
setInterval(() => {}, 1000);
`);
    const server = spawn(builtCocServer(), ['--port', '0', '--node', process.execPath, '--entry', entry, '--'], {
        stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, ...env },
    });
    let [stderr, url] = ['', undefined as string | undefined];
    server.stderr.on('data', (chunk: Buffer) => {
        if (!url) {url = /\[coc-server\] listening on (http:\/\/\S+)\r?\n/.exec(stderr += chunk)?.[1];}
    });
    let events: http.Server | undefined;
    const close = async () => {
        if (server.exitCode === null && server.signalCode === null) {
            const exited = new Promise(resolve => server.once('exit', resolve));
            server.kill();
            await exited;
        }
        if (events) {
            setFrontSecret(undefined);
            events.closeAllConnections();
            events.close();
        }
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    };
    for (const deadline = Date.now() + 20_000; !url || !fs.existsSync(found);) {
        if (Date.now() > deadline) {
            await close();
            throw new Error('coc-server did not start its Node child in time');
        }
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    const config = JSON.parse(fs.readFileSync(found, 'utf-8')) as { port: number; secret: string };
    const channel = new InternalChannelClient(config);
    const serveEvents = async (registrations: readonly FrontRegistration[]) => {
        setFrontSecret(config.secret);
        const handle = createFrontEventHandler(registrations);
        // What else coc-server asks is whether its Node server is healthy.
        events = http.createServer((req, res) => { if (!handle(req, res)) {res.end('{}');} });
        await new Promise<void>(resolve => events!.listen(0, '127.0.0.1', resolve));
        await channel.listening((events.address() as AddressInfo).port);
    };
    return { channel, url, serveEvents, close };
}

export interface RustFront {
    /** The URL coc-server printed (its bound address). */
    readonly url: string;
    /** coc-server's process id. */
    readonly pid: number;
    readonly dataDir: string;
    /** Everything coc-server and its Node child have printed. */
    log(): string;
    /** Kill coc-server without a word, and wait until its Node child has stopped too. The data stays. */
    kill(): Promise<void>;
    /** Its exit code, once `stop` made both servers end by themselves. The data stays. */
    endedBy(stop: () => Promise<void>): Promise<number | null>;
    close(): Promise<void>;
}

/**
 * The Rust front: `coc-server` bound to `host` on a free port, spawning
 * `coc serve` from packages/coc/dist on a temporary data directory and
 * proxying every call to it. The data directory's config.yaml turns off what
 * the in-process Node target turns off through `fileConfig`. Resolves once it
 * is ready. `env` is added to this process's environment for the front (and
 * its Node child), e.g. `COC_SERVICE_OWNER_<SERVICE>` switches.
 * Set `terminalEnabled` to exercise terminal WebSocket upgrades.
 * `dataDir` starts it on the data a killed one left. `config` adds lines to config.yaml.
 * `entry` starts another Node entry than packages/coc/dist's.
 */
export async function startRustFront(host = '127.0.0.1', env: Record<string, string> = {}, terminalEnabled = false, dataDir?: string, config: readonly string[] = [], entry = COC_ENTRY): Promise<RustFront> {
    // The front picks the Node server's port, frees it and then spawns the
    // server, so another process can take it in between. Retry that race.
    for (let attempt = 1; ; attempt++) {
        try {
            return await startRustFrontOnce(host, env, terminalEnabled, dataDir, config, entry);
        } catch (err) {
            if (attempt >= 3 || !/is already in use/.test(String(err))) {throw err;}
        }
    }
}

async function startRustFrontOnce(host: string, env: Record<string, string>, terminalEnabled: boolean, keptDataDir: string | undefined, config: readonly string[], entry: string): Promise<RustFront> {
    const binary = builtCocServer();
    const dataDir = keptDataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-rust-'));
    if (!keptDataDir) {fs.writeFileSync(path.join(dataDir, 'config.yaml'), [
        'terminal:',
        `  enabled: ${terminalEnabled}`,
        'skills:',
        '  autoUpdate: false',
        '  defaultSkills: []',
        ...config,
        '',
    ].join('\n'));}
    const child = spawn(binary, [
        '--port', '0', '--host', host, '--node', process.execPath, '--entry', entry,
        '--', '-d', dataDir, '--no-drain', '--no-color',
    ], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    let output = '';
    let stderr = '';
    let closing = false;
    const exited = new Promise<number | null>(resolve => child.once('exit', (code, signal) => {
        // A server that dies under a test only shows there as a closed socket.
        if (!closing) {console.error(`rust-front exited with ${code ?? signal} during the tests:\n${output.slice(-4000)}`);}
        resolve(code);
    }));
    const baseUrl = await new Promise<string>((resolve, reject) => {
        let url: string | undefined;
        const timer = setTimeout(() => reject(new Error(`rust-front did not get ready in 60s:\n${output}`)), 60_000);
        // coc-server's own lines are on stderr; match whole lines, since a
        // chunk can end inside the port number.
        child.stderr!.on('data', (chunk: Buffer) => {
            output += chunk.toString();
            stderr += chunk.toString();
            url ??= /\[coc-server\] listening on (http:\/\/\S+)\r?\n/.exec(stderr)?.[1];
            if (url && /\[coc-server\] ready\b/.test(stderr)) {
                clearTimeout(timer);
                resolve(url);
            }
        });
        child.stdout!.on('data', (chunk: Buffer) => { output += chunk.toString(); });
        void exited.then(code => {
            clearTimeout(timer);
            // close() removes the folder itself, once the Node child is gone too.
            if (!closing && !keptDataDir) {fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });}
            reject(new Error(`rust-front exited with ${code} before it was ready:\n${output}`));
        });
    });
    return {
        url: baseUrl,
        pid: child.pid!,
        dataDir,
        log: () => output,
        async kill() {
            closing = true;
            // The Node child writes to the same pipes: they close once it has stopped too.
            const gone = new Promise(resolve => child.once('close', resolve));
            child.kill('SIGKILL');
            await gone;
        },
        async endedBy(stop) {
            closing = true;
            const gone = new Promise(resolve => child.once('close', resolve));
            await stop();
            await gone;
            return exited;
        },
        async close() {
            // coc-server forwards SIGTERM to the Node child and exits with it.
            // Windows has no SIGTERM: end the tree, or the Node child outlives its front.
            closing = true;
            if (process.platform === 'win32') {
                spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
            } else {
                child.kill('SIGTERM');
            }
            const timeout = new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 15_000));
            if (await Promise.race([exited, timeout]) === 'timeout') {child.kill('SIGKILL');}
            // A killed process can hold its files a moment longer on Windows.
            fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        },
    };
}

const rustFront: TargetFactory = {
    name: 'rust front',
    async start() {
        const front = await startRustFront();
        return target('rust front', front.url, true, () => front.close(), { addRepo: rpcAddRepo(front.url) });
    },
};

function externalServer(url: string): TargetFactory {
    const baseUrl = url.replace(/\/+$/, '');
    return {
        name: `server at ${baseUrl}`,
        start: async () => target(`server at ${baseUrl}`, baseUrl, false, async () => {}, { addRepo: rpcAddRepo(baseUrl) }),
    };
}

const IN_PROCESS = new Map<string, TargetFactory>([['node', nodeServer], ['mock', mockServer], ['rust-front', rustFront]]);

/**
 * The servers to check: COC_CONFORMANCE_URL if set; else the in-process
 * servers COC_CONFORMANCE_TARGET names (`node`, `mock`, `rust-front`, or a
 * comma list); else a fresh Node server. A `rust-front` that is not built is an
 * error.
 */
export function conformanceTargets(): TargetFactory[] {
    const url = process.env.COC_CONFORMANCE_URL?.trim();
    if (url) {return [externalServer(url)];}
    return targetNames().map(name => {
        const factory = IN_PROCESS.get(name);
        if (!factory) {throw new Error(`COC_CONFORMANCE_TARGET: unknown target "${name}" (known: ${[...IN_PROCESS.keys()].join(', ')})`);}
        if (factory === rustFront) {builtCocServer();}
        return factory;
    });
}

/** Why `factory` can't run a check, or undefined when it can. */
export function gapReason(factory: TargetFactory, check: 'realGit' | string): string | undefined {
    return check === 'realGit' ? factory.gaps?.realGit : factory.gaps?.diverges?.[check];
}
