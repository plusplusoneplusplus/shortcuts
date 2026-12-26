/**
 * Targets for the Connect API conformance suite.
 *
 * The suite talks to a server only through the public Connect API, so the
 * same tests can check any implementation. Set COC_CONFORMANCE_URL to run it
 * against a server that is already running; the tests then only create state
 * they clean up themselves.
 *
 * COC_CONFORMANCE_TARGET picks the servers the suite starts, as a comma
 * list: `rust-front`, the built `coc-server` (see
 * packages/coc-native/rust/server), and `mock` (the default), the coc-api mock
 * server that serves every service from in-memory fixtures. Checks a target
 * can't meet carry a per-target skip with its reason (see {@link TargetGaps}).
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DescService } from '@bufbuild/protobuf';
import type { Client } from '@connectrpc/connect';
import { createCocClient, createCocTransport, ProjectService, startMockCocServer } from '@plusplusoneplusplus/coc-api';
import { afterAll } from 'vitest';
import { findCocServerBinary } from '../helpers/coc-server-binary';

/**
 * A home folder of the test file's own, for its servers too: no test reads the
 * settings and sign-ins of whoever runs the suite. It lies in the real one,
 * because the server lets every page read the temporary folder.
 */
function useOwnHome(): void {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.coc-conformance-home-')));
    Object.assign(process.env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), APPDATA: path.join(home, 'AppData', 'Roaming') });
    for (const folder of ['GH_CONFIG_DIR', 'AZURE_CONFIG_DIR', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'COPILOT_HOME', 'FREEHAND_HOME']) {delete process.env[folder];}
    afterAll(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
}
useOwnHome();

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
    /** Known differences from coc-server, by check; see the test that uses each key. */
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
export const COC_ENTRY = path.join(REPO_ROOT, 'packages', 'coc', 'dist', 'index.js');

/** The coc-server to test, or an error that says what to build. `entry`: the file it finds its installed files beside. */
export function builtCocServer(entry = COC_ENTRY): string {
    const binary = findCocServerBinary();
    if (!binary) {
        throw new Error('rust-front: the coc-server binary is not built (npm run build:native:core -w packages/coc-native, or cargo build --manifest-path packages/coc-native/rust/Cargo.toml -p coc-server), or COC_SERVER_BIN names no file');
    }
    if (!fs.existsSync(entry)) {throw new Error('rust-front: packages/coc/dist/index.js is not built (npm run build -w packages/coc)');}
    return binary;
}

function targetNames(): string[] {
    return (process.env.COC_CONFORMANCE_TARGET ?? 'mock').split(',').map(n => n.trim().toLowerCase()).filter(Boolean);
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

export interface RustFront {
    /** The URL coc-server printed (its bound address). */
    readonly url: string;
    /** coc-server's process id. */
    readonly pid: number;
    readonly dataDir: string;
    /** Everything coc-server has printed. */
    log(): string;
    /** Kill coc-server without a word. The data stays. */
    kill(): Promise<void>;
    /** Its exit code, once `stop` made it end by itself. The data stays. */
    endedBy(stop: () => Promise<void>): Promise<number | null>;
    close(): Promise<void>;
}

/**
 * `coc-server` bound to `host` on a free port, on a temporary data directory.
 * Resolves once it is ready. `env` is added to this process's environment.
 * Set `terminalEnabled` to exercise terminal WebSocket upgrades.
 * `dataDir` starts it on the data a killed one left. `config` adds lines to config.yaml.
 * `entry` has it look for its installed files beside another file than packages/coc/dist's.
 */
export async function startRustFront(host = '127.0.0.1', env: Record<string, string> = {}, terminalEnabled = false, keptDataDir?: string, config: readonly string[] = [], entry = COC_ENTRY): Promise<RustFront> {
    const binary = builtCocServer(entry);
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
        '--port', '0', '--host', host, '--entry', entry,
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
    // The pipes close once every program it started has stopped too.
    const gone = new Promise<void>(resolve => child.once('close', () => resolve()));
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
        void exited.then(async code => {
            clearTimeout(timer);
            // What it said last can come after its exit.
            await Promise.race([gone, new Promise(done => setTimeout(done, 5_000))]);
            // close() removes the folder itself, once everything is gone.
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
            child.kill('SIGKILL');
            await gone;
        },
        async endedBy(stop) {
            closing = true;
            await stop();
            await gone;
            return exited;
        },
        async close() {
            closing = true;
            child.kill('SIGTERM');
            const timeout = new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 15_000));
            if (await Promise.race([gone, timeout]) === 'timeout') {child.kill('SIGKILL');}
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

const IN_PROCESS = new Map<string, TargetFactory>([['mock', mockServer], ['rust-front', rustFront]]);

/**
 * The servers to check: COC_CONFORMANCE_URL if set; else the servers
 * COC_CONFORMANCE_TARGET names (`mock`, `rust-front`, or a comma list). A
 * `rust-front` that is not built is an error.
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
