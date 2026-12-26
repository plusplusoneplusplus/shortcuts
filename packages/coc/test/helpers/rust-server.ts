/**
 * `createExecutionServer` for suites about what coc-server answers: it starts one without a Node server on
 * the suite's data folder. The suite's `store` reads and writes the same chat database.
 */
import * as fs from 'fs';
import * as path from 'path';
import { SqliteProcessStore, type ProcessStore } from '@plusplusoneplusplus/forge';
import { startRustFront } from '../conformance/targets';
import { queueRequest } from './queue-rpc-request';
import { everythingInRust } from './rust-switches';

export { isWorkspaceWireRequest, workspaceRequest } from './workspace-rpc-request';

export interface RustServer {
    url: string;
    store: ProcessStore;
    /** What it has printed. */
    log(): string;
    /** Stops it and closes the suite's `store`, so that Windows can delete the folder. */
    close(): Promise<void>;
}

/** Closes `store` unless its suite has; a suite may also close it later. */
function closeStore(store: SqliteProcessStore | undefined): void {
    try {store?.close();} catch {/* It is closed. */}
    if (store) {store.close = () => {};}
}

/** `queue.autoStart: false` pauses the queue once the server runs; `fileConfig` goes into its config.yaml. */
export async function createExecutionServer(options: { dataDir: string; store?: ProcessStore; queue?: { autoStart?: boolean }; fileConfig?: object; port?: number; host?: string }): Promise<RustServer> {
    const { dataDir } = options;
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'config.yaml'), JSON.stringify({ terminal: { enabled: false }, skills: { autoUpdate: false, defaultSkills: [] }, ...options.fileConfig }));
    const entry = path.join(dataDir, 'entry.cjs');
    // GetServer names the build by the page's files beside the entry.
    fs.mkdirSync(path.join(dataDir, 'server/spa/client/dist'), { recursive: true });
    for (const file of ['bundle.css', 'bundle.js']) {fs.writeFileSync(path.join(dataDir, 'server/spa/client/dist', file), '');}
    fs.writeFileSync(entry, 'throw new Error("this test runs without Node");\n');
    const server = await startRustFront('127.0.0.1', { ...everythingInRust(), COC_SERVER_WITHOUT_NODE: '1' }, false, dataDir, [], entry);
    if (options.queue?.autoStart === false) {await queueRequest(server.url, `${server.url}/api/queue/pause`, { method: 'POST' });}
    let own: SqliteProcessStore | undefined;
    return {
        url: server.url,
        log: () => server.log(),
        get store() { return options.store ?? (own ??= new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') })); },
        async close() {
            own?.close();
            closeStore(options.store as SqliteProcessStore | undefined);
            await server.endedBy(async () => { process.kill(server.pid, 'SIGTERM'); });
        },
    };
}
