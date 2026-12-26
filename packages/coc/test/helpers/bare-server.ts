/**
 * `createExecutionServer` for suites that only need repos as setup. It runs
 * without coc-server, whose ProjectService registers repos, so
 * `workspaceRequest` of this file takes the old `/api/workspaces` requests
 * straight to that server's store.
 */
import * as path from 'path';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { createExecutionServer as create } from '../../src/server/index';
import { disposeLanguageServersForWorkspace } from '../../src/server/language-servers/active';
import { registerRepoFolder } from '../../src/server/workspaces/repo-registration';
import type { WorkspaceWireResponse } from './workspace-rpc-request';

export { isWorkspaceWireRequest } from './workspace-rpc-request';

/** The stores of the servers started here, by port. */
const stores = new Map<string, ProcessStore>();

export const createExecutionServer: typeof create = async options => {
    const server = await create(options);
    stores.set(new URL(server.url).port, server.store);
    return server;
};

function reply(status: number, body?: unknown): WorkspaceWireResponse {
    const text = body === undefined ? '' : JSON.stringify(body);
    return { status, body: text, rawBody: Buffer.from(text), headers: body === undefined ? {} : { 'content-type': 'application/json' } };
}

export async function workspaceRequest(url: string, options: { method?: string; body?: unknown } = {}): Promise<WorkspaceWireResponse> {
    const { port, pathname } = new URL(url);
    const store = stores.get(port);
    if (!store) {throw new Error(`No server of createExecutionServer in bare-server.ts listens on port ${port}`);}
    const method = options.method?.toUpperCase() ?? 'GET';
    const body = (typeof options.body === 'string' ? JSON.parse(options.body) : options.body ?? {}) as Partial<WorkspaceInfo>;
    if (pathname === '/api/workspaces') {
        if (method === 'GET') {return reply(200, { workspaces: await store.getWorkspaces() });}
        const { id, name, rootPath } = body;
        if (!name || !rootPath) {throw new Error('A repo needs a name and a rootPath');}
        if (!id) {return reply(201, await registerRepoFolder(store, { name, rootPath }));}
        const repo = { ...body, id, name, rootPath: path.resolve(rootPath) };
        await store.registerWorkspace(repo);
        return reply(201, repo);
    }
    const id = decodeURIComponent(pathname.slice('/api/workspaces/'.length));
    if (method === 'DELETE') {
        await store.removeWorkspace(id);
        // As when coc-server says that it removed one (front-projects.ts).
        await disposeLanguageServersForWorkspace(id);
        return reply(204);
    }
    return reply(200, { workspace: await store.updateWorkspace(id, body) });
}
