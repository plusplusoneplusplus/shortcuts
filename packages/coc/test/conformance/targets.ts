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
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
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

function externalServer(url: string): TargetFactory {
    const baseUrl = url.replace(/\/+$/, '');
    return {
        name: `server at ${baseUrl}`,
        start: async () => target(`server at ${baseUrl}`, baseUrl, false, async () => {}, { addRepo: rpcAddRepo(baseUrl) }),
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
