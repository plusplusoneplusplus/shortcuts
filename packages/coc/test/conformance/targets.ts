/**
 * Targets for the Connect API conformance suite.
 *
 * The suite talks to a server only through the public Connect API, so the
 * same tests can check any implementation. By default it starts this
 * package's Node server on a temporary data directory. Set
 * COC_CONFORMANCE_URL to run it against a server that is already running
 * instead (for example the Rust server while it is being built); the tests
 * then only create state they clean up themselves.
 */
import * as fs from 'fs';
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
    close(): Promise<void>;
}

export interface TargetFactory {
    readonly name: string;
    start(): Promise<ConformanceTarget>;
}

function target(name: string, baseUrl: string, isolated: boolean, close: () => Promise<void>): ConformanceTarget {
    const transport = createCocTransport({ baseUrl });
    return { name, baseUrl, isolated, client: service => createCocClient(service, transport), close };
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
        });
    },
};

function externalServer(url: string): TargetFactory {
    const baseUrl = url.replace(/\/+$/, '');
    return { name: `server at ${baseUrl}`, start: async () => target(`server at ${baseUrl}`, baseUrl, false, async () => {}) };
}

/** The servers to check: COC_CONFORMANCE_URL if set, else a fresh Node server. */
export function conformanceTargets(): TargetFactory[] {
    const url = process.env.COC_CONFORMANCE_URL?.trim();
    return url ? [externalServer(url)] : [nodeServer];
}
