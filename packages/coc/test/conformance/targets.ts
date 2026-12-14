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
 * COC_CONFORMANCE_TARGET picks the in-process servers to check, as a comma
 * list: `node` (the default) and `mock`, the coc-api mock server that serves
 * every service from in-memory fixtures. Checks a target can't meet carry a
 * per-target skip with its reason (see {@link TargetGaps}).
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import type { DescService } from '@bufbuild/protobuf';
import type { Client } from '@connectrpc/connect';
import { createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { createExecutionServer } from '../../src/server/index';

export interface ConformanceTarget {
    /** Shown in test names. */
    readonly name: string;
    readonly baseUrl: string;
    /** True when the suite started the server and owns its data directory. */
    readonly isolated: boolean;
    client<S extends DescService>(service: S): Client<S>;
    /**
     * Makes a folder on this machine known to the server as a repo and
     * answers its repo id. The API has no RPC for this yet, so it goes
     * through the server's REST route; unset when the server can't reach
     * this machine's folders.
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

/** Registers a folder through POST /api/workspaces and removes it with DELETE. */
function restAddRepo(baseUrl: string): NonNullable<ConformanceTarget['addRepo']> {
    return async (rootPath, name) => {
        const res = await fetch(`${baseUrl}/api/workspaces`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name, rootPath }),
        });
        if (res.status !== 201) {throw new Error(`registering ${rootPath} answered HTTP ${res.status}: ${await res.text()}`);}
        const { id } = await res.json() as { id: string };
        return {
            id,
            remove: async () => { await fetch(`${baseUrl}/api/workspaces/${encodeURIComponent(id)}`, { method: 'DELETE' }); },
        };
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
        }, { addRepo: restAddRepo(server.url) });
    },
};

/** The coc-api package folder, found through its package.json (an exported subpath). */
const cocApiDir = () => path.dirname(require.resolve('@plusplusoneplusplus/coc-api/package.json'));

function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const { port } = probe.address() as net.AddressInfo;
            probe.close(() => resolve(port));
        });
    });
}

/** Runs dist/mock/cli.js on a free port; used when the mock module exports no start function. */
async function spawnMockCli(): Promise<{ url: string; close(): Promise<void> }> {
    const cli = path.join(cocApiDir(), 'dist/mock/cli.js');
    if (!fs.existsSync(cli)) {throw new Error(`${cli} is missing: build packages/coc-api first`);}
    const port = await freePort();
    const child = spawn(process.execPath, [cli, '--port', String(port), '--reply-delay', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const url = await new Promise<string>((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error(`mock server did not start: ${out}`)), 15_000);
        const onData = (chunk: Buffer) => {
            out += chunk.toString();
            const found = /Mock CoC server on (http:\/\/\S+?)\/rpc/.exec(out);
            if (found) { clearTimeout(timer); resolve(found[1]); }
        };
        child.stdout!.on('data', onData);
        child.stderr!.on('data', onData);
        child.once('exit', code => { clearTimeout(timer); reject(new Error(`mock server exited with ${code}: ${out}`)); });
    });
    return {
        url,
        close: () => new Promise<void>(resolve => {
            if (child.exitCode !== null) { resolve(); return; }
            child.once('exit', () => resolve());
            child.kill('SIGTERM');
        }),
    };
}

/**
 * The coc-api mock server. Its state is seeded fixtures, not an empty data
 * directory, so it counts as not isolated: tests only rely on what they create.
 */
const mockServer: TargetFactory = {
    name: 'mock server',
    gaps: {
        realGit: 'the mock serves git from in-memory fixtures and cannot add a folder on disk as a repo',
        diverges: {
            // By design: the mock has no network, no real identity, and serves dev pages from any origin.
            corsLoopbackOnly: 'by design: the mock answers CORS for any origin and allows any request header',
            remoteHealthProbe: 'by design: the mock probes nothing; a server is offline only when its address contains "offline"',
            serverIdentity: 'mock fixture: GetServer answers version "mock" and identity "mock-server", not a semver and a UUID',
            // Mock bugs: the Node server checks these and the mock does not.
            pairingBlankSshHost: 'mock bug: StartPairing takes a whitespace-only ssh_host',
            remoteServerKind: 'mock bug: TestRemoteServer without a kind succeeds instead of InvalidArgument',
            remoteServerEmptyId: 'mock bug: RemoveRemoteServer with an empty id answers NotFound, not InvalidArgument',
            gitEmptyRepoId: 'mock bug: GitService answers NotFound, not InvalidArgument, for an empty repo_id',
            gitDiffEmptyPath: 'mock bug: Diff with an empty path answers an empty diff, not InvalidArgument',
            gitRunEmptyPaths: 'mock bug: Run discard/delete_untracked with no paths, or stage with a blank path, succeed instead of InvalidArgument',
            gitPathOutsideRepo: 'mock bug: Run stage/discard/delete_untracked take a path outside the repo such as "../x"',
            gitNoOperation: 'mock bug: Run continue_operation/abort_operation with no merge or rebase stopped succeed instead of FailedPrecondition',
        },
    },
    async start() {
        // In process when coc-api's public entry exports the mock's start
        // function; else its CLI (package boundaries forbid reaching into src/).
        const api = await import('@plusplusoneplusplus/coc-api') as Record<string, unknown>;
        const startMock = api.startMockCocServer as ((o: { port: number; replyDelayMs: number }) => Promise<{ url: string; close(): Promise<void> }>) | undefined;
        const server = typeof startMock === 'function'
            ? await startMock({ port: 0, replyDelayMs: 0 })
            : await spawnMockCli();
        return target('mock server', server.url, false, () => server.close());
    },
};

function externalServer(url: string): TargetFactory {
    const baseUrl = url.replace(/\/+$/, '');
    return {
        name: `server at ${baseUrl}`,
        start: async () => target(`server at ${baseUrl}`, baseUrl, false, async () => {}, { addRepo: restAddRepo(baseUrl) }),
    };
}

const IN_PROCESS: Record<string, TargetFactory> = { node: nodeServer, mock: mockServer };

/**
 * The servers to check: COC_CONFORMANCE_URL if set; else the in-process
 * servers COC_CONFORMANCE_TARGET names (`node`, `mock`, or `node,mock`);
 * else a fresh Node server.
 */
export function conformanceTargets(): TargetFactory[] {
    const url = process.env.COC_CONFORMANCE_URL?.trim();
    if (url) {return [externalServer(url)];}
    const names = (process.env.COC_CONFORMANCE_TARGET ?? 'node').split(',').map(n => n.trim().toLowerCase()).filter(Boolean);
    return names.map(name => {
        const factory = IN_PROCESS[name];
        if (!factory) {throw new Error(`COC_CONFORMANCE_TARGET: unknown target "${name}" (known: ${Object.keys(IN_PROCESS).join(', ')})`);}
        return factory;
    });
}

/** Why `factory` can't run a check, or undefined when it can. */
export function gapReason(factory: TargetFactory, check: 'realGit' | string): string | undefined {
    return check === 'realGit' ? factory.gaps?.realGit : factory.gaps?.diverges?.[check];
}
