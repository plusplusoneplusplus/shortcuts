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
import * as os from 'os';
import * as path from 'path';
import { it } from 'vitest';
import type { DescService } from '@bufbuild/protobuf';
import type { Client } from '@connectrpc/connect';
import { createCocClient, createCocTransport, ProjectService, startMockCocServer } from '@plusplusoneplusplus/coc-api';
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
function rpcAddRepo(baseUrl: string): NonNullable<ConformanceTarget['addRepo']> {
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

/** `COC_SERVER_BIN`, else a debug or release build in the coc-native workspace. */
export function findCocServerBinary(): string | undefined {
    const fromEnv = process.env.COC_SERVER_BIN?.trim();
    if (fromEnv) {return fs.existsSync(fromEnv) ? fromEnv : undefined;}
    return ['debug', 'release']
        .map(profile => path.join(REPO_ROOT, 'packages', 'coc-native', 'rust', 'target', profile, `coc-server${EXE}`))
        .find(candidate => fs.existsSync(candidate));
}

const COC_ENTRY = path.join(REPO_ROOT, 'packages', 'coc', 'dist', 'index.js');

/** Why the rust-front target can't run here, or undefined when it can. */
export function rustFrontUnavailable(): string | undefined {
    if (!findCocServerBinary()) {
        return 'the coc-server binary is not built (cargo build --manifest-path packages/coc-native/rust/Cargo.toml -p coc-server, or set COC_SERVER_BIN)';
    }
    if (!fs.existsSync(COC_ENTRY)) {return 'packages/coc/dist/index.js is not built (npm run build -w packages/coc)';}
    return undefined;
}

export interface RustFront {
    /** The URL coc-server printed (its bound address). */
    readonly url: string;
    readonly dataDir: string;
    close(): Promise<void>;
}

/**
 * The Rust front: `coc-server` bound to `host` on a free port, spawning
 * `coc serve` from packages/coc/dist on a temporary data directory and
 * proxying every call to it. The data directory's config.yaml turns off what
 * the in-process Node target turns off through `fileConfig`. Resolves once it
 * is ready. `env` is added to this process's environment for the front (and
 * its Node child), e.g. `COC_SERVICE_OWNER_<SERVICE>` switches.
 */
export async function startRustFront(host = '127.0.0.1', env: Record<string, string> = {}): Promise<RustFront> {
    // The front picks the Node server's port, frees it and then spawns the
    // server, so another process can take it in between. Retry that race.
    for (let attempt = 1; ; attempt++) {
        try {
            return await startRustFrontOnce(host, env);
        } catch (err) {
            if (attempt >= 3 || !/is already in use/.test(String(err))) {throw err;}
        }
    }
}

async function startRustFrontOnce(host: string, env: Record<string, string>): Promise<RustFront> {
    const binary = findCocServerBinary();
    if (!binary) {throw new Error(`rust-front: ${rustFrontUnavailable()}`);}
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-rust-'));
    fs.writeFileSync(path.join(dataDir, 'config.yaml'), [
        'terminal:',
        '  enabled: false',
        'skills:',
        '  autoUpdate: false',
        '  defaultSkills: []',
        '',
    ].join('\n'));
    const child = spawn(binary, [
        '--port', '0', '--host', host, '--node', process.execPath, '--entry', COC_ENTRY,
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
            if (!closing) {fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });}
            reject(new Error(`rust-front exited with ${code} before it was ready:\n${output}`));
        });
    });
    return {
        url: baseUrl,
        dataDir,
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
 * comma list); else a fresh Node server. A `rust-front` that is not built is
 * left out, with one skipped test per suite saying why.
 */
export function conformanceTargets(): TargetFactory[] {
    const url = process.env.COC_CONFORMANCE_URL?.trim();
    if (url) {return [externalServer(url)];}
    const names = (process.env.COC_CONFORMANCE_TARGET ?? 'node').split(',').map(n => n.trim().toLowerCase()).filter(Boolean);
    return names.flatMap(name => {
        const factory = IN_PROCESS.get(name);
        if (!factory) {throw new Error(`COC_CONFORMANCE_TARGET: unknown target "${name}" (known: ${[...IN_PROCESS.keys()].join(', ')})`);}
        const unavailable = factory === rustFront ? rustFrontUnavailable() : undefined;
        if (unavailable) {
            it.skip(`rust front [skipped: ${unavailable}]`, () => {});
            return [];
        }
        return [factory];
    });
}

/** Why `factory` can't run a check, or undefined when it can. */
export function gapReason(factory: TargetFactory, check: 'realGit' | string): string | undefined {
    return check === 'realGit' ? factory.gaps?.realGit : factory.gaps?.diverges?.[check];
}
