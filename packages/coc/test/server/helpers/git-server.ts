/** The coc-server that answers GitService in the git suites, without a Node server. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll } from 'vitest';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { createExecutionServer, type RustServer } from '../../helpers/rust-server';
import { safeRmSync } from '../../helpers/safe-rm';

export interface GitServerDeps {
    /** Its repos are registered with the server before each call. */
    store: Pick<ProcessStore, 'getWorkspaces'>;
    /** Without it, the calls of a suite share one server on a folder of its own. */
    dataDir?: string;
    fileConfig?: object;
}

interface Running { server: Promise<RustServer>; repos: Map<string, string>; own: boolean }
const running = new Map<string, Running>();
let shared: string | undefined;

/** Its server for `deps`, started by the first call, which knows every repo of the store. */
export async function gitServer({ store, dataDir, fileConfig }: GitServerDeps): Promise<RustServer> {
    const folder = dataDir ?? (shared ??= fs.mkdtempSync(path.join(os.tmpdir(), 'coc-git-server-')));
    let it = running.get(folder);
    if (!it) {
        it = { server: createExecutionServer({ dataDir: folder, fileConfig }), repos: new Map(), own: !dataDir };
        running.set(folder, it);
    }
    const server = await it.server;
    for (const repo of await store.getWorkspaces()) {
        if (it.repos.get(repo.id) === repo.rootPath) {continue;}
        await server.store.registerWorkspace(repo);
        it.repos.set(repo.id, repo.rootPath);
    }
    return server;
}

/** Call it before deleting a `dataDir`; it runs by itself after a suite. */
export async function closeGitServers(): Promise<void> {
    for (const [folder, { server, own }] of [...running]) {
        running.delete(folder);
        await (await server.catch(() => undefined))?.close();
        if (own) {safeRmSync(folder);}
    }
    shared = undefined;
}

afterAll(closeGitServers, 60_000);
