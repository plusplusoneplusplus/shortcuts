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
 *
 * COC_CONFORMANCE_OWNERS=all gives the Rust front every other switch too
 * wherever a test turns one on, since most tests only turn on their own part.
 * What a test sets to `node` stays there, and so does what needs it.
 *
 * Without it such a front has the defaults (`rust/server/src/owner_defaults.rs`)
 * beside what the test turns on, as users do. A front with nothing turned on
 * leaves everything to Node.
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import type { DescService } from '@bufbuild/protobuf';
import type { Client } from '@connectrpc/connect';
import { createCocClient, createCocTransport, ProjectService, startMockCocServer } from '@plusplusoneplusplus/coc-api';
import { configureInternalChannel, InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import { afterAll, expect, vi } from 'vitest';
import { setFrontSecret } from '../../src/server/front';
import { createFrontEventHandler, type FrontRegistration } from '../../src/server/front-events';
import { createExecutionServer } from '../../src/server/index';
import { registerRepoFolder } from '../../src/server/workspaces/repo-registration';
import { defaultsInNode, everythingInRust } from '../helpers/rust-switches';
import { findCocServerBinary, spawnFrontBesideStandIn, type FrontProcess } from '../helpers/stand-in-front';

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
    gaps: {
        diverges: {
            extensions: 'coc-server answers ExtensionService, and the Node server alone has none in front of it',
            files: 'coc-server answers FileService, and the Node server alone has none in front of it',
            chatApps: 'coc-server answers MessagingService, and the Node server alone has none in front of it',
            git: 'coc-server answers GitService, and the Node server alone has none in front of it',
            projects: 'coc-server answers ProjectService, and the Node server alone has none in front of it',
            sandboxes: 'coc-server answers SandboxService, and the Node server alone has none in front of it',
            settings: 'coc-server answers SettingService, and the Node server alone has none in front of it',
            serverPage: 'coc-server answers all of ServerService, and the Node server alone has none in front of it',
        },
    },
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
        }, {
            async addRepo(rootPath, name) {
                const { id } = await registerRepoFolder(server.store, { rootPath, name });
                return { id, remove: async () => { await server.store.removeWorkspace(id); } };
            },
        });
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
export const COC_ENTRY = path.join(REPO_ROOT, 'packages', 'coc', 'dist', 'index.js');

/** The coc-server to test, or an error that says what to build. `entry`: the Node server it is to start. */
export function builtCocServer(entry = COC_ENTRY): string {
    const binary = findCocServerBinary();
    if (!binary) {
        throw new Error('rust-front: the coc-server binary is not built (npm run build:native:core -w packages/coc-native, or cargo build --manifest-path packages/coc-native/rust/Cargo.toml -p coc-server), or COC_SERVER_BIN names no file');
    }
    if (!fs.existsSync(entry)) {throw new Error('rust-front: packages/coc/dist/index.js is not built (npm run build -w packages/coc)');}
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

/** Switches that need one a test keeps at `node`, by what coc-server says when it refuses to start. */
const needing = new Map<string, Set<string>>();

/** `env` for a Rust front, with the other switches on as well when COC_CONFORMANCE_OWNERS asks for it. */
function withOtherOwners(env: Record<string, string>): Record<string, string> {
    // Everything is at coc-server there, and `node` stops its start.
    if (env.COC_SERVER_WITHOUT_NODE === '1') {return env;}
    env = { COC_SERVER_WITHOUT_NODE: '0', ...env };
    // The front that Rust's answers are compared with.
    if (!Object.keys(env).some(name => /_OWNER_/.test(name) && env[name] !== 'node')) {return { ...defaultsInNode(), ...env };}
    if (process.env.COC_CONFORMANCE_OWNERS !== 'all') {return env;}
    // A test that moves no turns scripts its agent in the Node server, where coc-server's turns would not see it.
    const owners = { ...everythingInRust(Object.keys(env).some(name => name.startsWith('COC_TURN_OWNER_'))), ...env };
    const off = Object.keys(env).filter(name => /_OWNER_/.test(name) && env[name] === 'node');
    for (const name of off) {
        for (const other of needing.get(name) ?? []) {
            if (other in env) {continue;}
            owners[other] = 'node';
            off.push(other);
        }
    }
    return owners;
}

/** Whether `error` is coc-server refusing a switch because of another one that is off, now remembered in {@link needing}. */
function learnedNeed(error: unknown): boolean {
    const refused = /(COC_\w+_OWNER_\w+)=server (?:with \w+=server )?needs (COC_\w+)=server/.exec(String(error));
    if (process.env.COC_CONFORMANCE_OWNERS !== 'all' || !refused) {return false;}
    const [, name, need] = refused;
    if (needing.get(need)?.has(name)) {return false;}
    needing.set(need, (needing.get(need) ?? new Set()).add(name));
    return true;
}

/** A coc-server whose Node server is this test process, on the internal channel. */
export interface StandInFront {
    channel: InternalChannelClient;
    /** Points this process at it, as if it ran behind it, until it is closed. */
    connect(): void;
    /** Where clients reach it, once it has a Node server (`serveEvents`). */
    url: string;
    /** Take the events coc-server sends its Node server; until then it sends none. */
    serveEvents(registrations: readonly FrontRegistration[]): Promise<void>;
    close(): Promise<void>;
}

/** Start one with a Node child that only passes on the channel's port and secret. */
export async function startFrontBesideStandIn(env: Record<string, string>): Promise<StandInFront> {
    const start = (): Promise<FrontProcess> => spawnFrontBesideStandIn(builtCocServer(__filename), withOtherOwners(env))
        .catch((error: unknown) => { if (learnedNeed(error)) {return start();} throw error; });
    const server = await start();
    const channel = new InternalChannelClient(server);
    let connected = false;
    const connect = () => {
        connected = true;
        configureInternalChannel(server);
    };
    let events: http.Server | undefined;
    const serveEvents = async (registrations: readonly FrontRegistration[]) => {
        const handle = createFrontEventHandler(registrations);
        // What else coc-server asks is whether its Node server is healthy.
        events = http.createServer((req, res) => {
            // Several of these servers may run in this process, each with its own secret.
            setFrontSecret(server.secret);
            if (!handle(req, res)) {res.end('{}');}
        });
        await new Promise<void>(resolve => events!.listen(0, '127.0.0.1', resolve));
        await channel.listening((events.address() as AddressInfo).port);
        // Only then can what coc-server runs ask this process.
        await vi.waitFor(() => expect(server.log()).toContain('[coc-server] ready'), { timeout: 30_000, interval: 10 });
    };
    const close = async () => {
        if (connected) {configureInternalChannel(undefined);}
        await server.close();
        if (events) {
            setFrontSecret(undefined);
            events.closeAllConnections();
            events.close();
        }
    };
    return { channel, connect, url: server.url, serveEvents, close };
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
 * `env.COC_SERVER_NODE` names another Node program than this one.
 */
export async function startRustFront(host = '127.0.0.1', env: Record<string, string> = {}, terminalEnabled = false, dataDir?: string, config: readonly string[] = [], entry = COC_ENTRY): Promise<RustFront> {
    // The front picks the Node server's port, frees it and then spawns the
    // server, so another process can take it in between. Retry that race.
    for (let attempt = 1; ; attempt++) {
        try {
            return await startRustFrontOnce(host, env, terminalEnabled, dataDir, config, entry);
        } catch (err) {
            if (learnedNeed(err)) {
                attempt--;
                continue;
            }
            if (attempt >= 3 || !/is already in use/.test(String(err))) {throw err;}
        }
    }
}

async function startRustFrontOnce(host: string, env: Record<string, string>, terminalEnabled: boolean, keptDataDir: string | undefined, config: readonly string[], entry: string): Promise<RustFront> {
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
        '--port', '0', '--host', host, '--node', env.COC_SERVER_NODE ?? process.execPath, '--entry', entry,
        '--', '-d', dataDir, '--no-drain', '--no-color',
    ], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...withOtherOwners(env) } });
    let output = '';
    let stderr = '';
    let closing = false;
    const exited = new Promise<number | null>(resolve => child.once('exit', (code, signal) => {
        // A server that dies under a test only shows there as a closed socket.
        if (!closing) {console.error(`rust-front exited with ${code ?? signal} during the tests:\n${output.slice(-4000)}`);}
        resolve(code);
    }));
    // The Node child writes to the same pipes: they close once it has stopped too.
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
            // coc-server forwards SIGTERM to the Node child and exits with it. On
            // Windows this kills it, and the Node child ends once it is gone. Not
            // with `taskkill`: the PIDs it goes by may be another test's by then.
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
        const asUsersStartIt = Object.fromEntries(Object.keys(defaultsInNode()).map(name => [name, '']));
        const front = await startRustFront(undefined, process.env.COC_CONFORMANCE_OWNERS === 'all' ? everythingInRust() : asUsersStartIt);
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
