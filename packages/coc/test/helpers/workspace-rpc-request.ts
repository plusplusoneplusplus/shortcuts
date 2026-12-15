/**
 * Runs a request written against the old workspace registry routes
 * (`GET`/`POST /api/workspaces`, `PATCH`/`DELETE /api/workspaces/:id`,
 * `GET /api/workspaces/discover`, `POST /api/workspaces/active`) through
 * ProjectService (ListRepos `all`, CreateRepo, UpdateRepo, DeleteRepo,
 * ListRepos `discover_path`, ReportActiveRepo) on the same server, and answers in that
 * wire's shape: the HTTP status the route used to send and its JSON body.
 *
 * Those routes are gone; this keeps the many suites that register a
 * workspace as setup (and the registry suites' status checks) running end to
 * end over the RPC.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import type { Client } from '@connectrpc/connect';
import { ProjectService, createCocClient, createCocTransport, type Repo } from '@plusplusoneplusplus/coc-api';

export interface WorkspaceWireResponse {
    status: number;
    body: string;
    headers: Record<string, string>;
    rawBody: Buffer;
}

const ITEM = /^\/api\/workspaces\/([^/]+)$/;
const NAMED = new Set(['discover', 'active']);

/** Whether a request names one of the old workspace registry routes. */
export function isWorkspaceWireRequest(url: string, method = 'GET'): boolean {
    const { pathname } = new URL(url, 'http://x');
    const m = method.toUpperCase();
    if (pathname === '/api/workspaces') {return m === 'GET' || m === 'POST';}
    if (pathname === '/api/workspaces/discover') {return m === 'GET';}
    if (pathname === '/api/workspaces/active') {return m === 'POST';}
    const item = ITEM.exec(pathname);
    return !!item && !NAMED.has(decodeURIComponent(item[1])) && (m === 'PATCH' || m === 'DELETE');
}

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.NotFound]: 404,
    [Code.AlreadyExists]: 409,
    [Code.FailedPrecondition]: 409,
};

/** The `code` the old routes' APIError bodies carried for each status. */
const REST_CODE: Record<number, string> = { 400: 'BAD_REQUEST', 404: 'NOT_FOUND', 409: 'CONFLICT' };

function reply(status: number, body?: unknown): WorkspaceWireResponse {
    const text = body === undefined ? '' : JSON.stringify(body);
    return { status, body: text, rawBody: Buffer.from(text), headers: body === undefined ? {} : { 'content-type': 'application/json' } };
}

function parse(body: unknown): Record<string, unknown> | undefined {
    if (body === undefined || body === null || body === '') {return {};}
    if (typeof body !== 'string') {return body as Record<string, unknown>;}
    try { return JSON.parse(body) as Record<string, unknown>; } catch { return undefined; }
}

/** `body` is the JSON text (or object) the old route took. */
export async function workspaceRequest(url: string, options: { method?: string; body?: unknown } = {}): Promise<WorkspaceWireResponse> {
    const parsed = new URL(url);
    const method = (options.method ?? 'GET').toUpperCase();
    const facade = workspacesFacade(createCocClient(ProjectService, createCocTransport({ baseUrl: parsed.origin })));
    const body = parse(options.body);
    if (!body) {return reply(400, { error: 'Invalid JSON body' });}
    try {
        if (parsed.pathname === '/api/workspaces') {
            if (method === 'GET') {return reply(200, await facade.list());}
            if (typeof body.name !== 'string' || !body.name || typeof body.rootPath !== 'string' || !body.rootPath) {
                return reply(400, { error: 'Missing required fields: name, rootPath' });
            }
            const ws = await facade.register({
                id: typeof body.id === 'string' ? body.id : undefined,
                name: body.name,
                rootPath: body.rootPath,
                color: typeof body.color === 'string' ? body.color : undefined,
                remoteUrl: typeof body.remoteUrl === 'string' ? body.remoteUrl : undefined,
            });
            return reply(201, ws);
        }
        if (parsed.pathname === '/api/workspaces/discover') {
            const dir = parsed.searchParams.get('path');
            if (!dir) {return reply(400, { error: 'Missing required query parameter: path' });}
            return reply(200, await facade.discover(dir));
        }
        if (parsed.pathname === '/api/workspaces/active') {
            if (typeof body.clientId !== 'string' || !body.clientId) {return reply(400, { error: 'Missing required field: clientId' });}
            const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId ? body.workspaceId : null;
            return reply(200, await facade.reportActiveWorkspace({ clientId: body.clientId, workspaceId }));
        }
        const id = decodeURIComponent(ITEM.exec(parsed.pathname)![1]);
        if (method === 'DELETE') {
            await facade.delete(id);
            return reply(204);
        }
        return reply(200, await facade.update(id, body as never));
    } catch (err) {
        const e = ConnectError.from(err);
        const status = STATUS[e.code] ?? 500;
        return reply(status, { error: e.rawMessage, code: REST_CODE[status] ?? 'INTERNAL_ERROR' });
    }
}

/** A Repo in the old workspace JSON shape; empty fields are left out. */
function workspaceJson(r: Repo): Record<string, unknown> {
    return {
        id: r.id, name: r.name, rootPath: r.rootPath,
        ...(r.color ? { color: r.color } : {}),
        ...(r.remoteUrl ? { remoteUrl: r.remoteUrl } : {}),
        ...(r.description ? { description: r.description } : {}),
        isGitRepo: r.isGitRepo,
        copyPath: r.copyPath || r.rootPath,
        ...(r.wsl ? { wsl: { distro: r.wsl.distro || null } } : {}),
        ...(r.virtual ? { virtual: true } : {}),
        ...(r.projectIcon ? { projectIcon: r.projectIcon } : {}),
        ...(r.projectColor ? { projectColor: r.projectColor } : {}),
        ...(r.archivedAt ? { archivedAt: timestampDate(r.archivedAt).toISOString() } : {}),
        ...(r.projectPinned !== undefined ? { projectPinned: r.projectPinned } : {}),
        ...(r.projectSortOrder !== undefined ? { projectSortOrder: r.projectSortOrder } : {}),
    };
}

const MASK: Record<string, string> = { name: 'name', color: 'color', rootPath: 'root_path', remoteUrl: 'remote_url', description: 'description' };

/** The old routes' operations over ProjectService. */
function workspacesFacade(rpc: Client<typeof ProjectService>) {
    return {
        list: async () => ({ workspaces: (await rpc.listRepos({ all: true })).repos.map(workspaceJson) }),
        register: async (req: { id?: string; name?: string; rootPath?: string; color?: string; remoteUrl?: string }) => {
            const { repo } = await rpc.createRepo({
                rootPath: req.rootPath ?? '', name: req.name ?? '', color: req.color ?? '', remoteUrl: req.remoteUrl ?? '', id: req.id ?? '',
            });
            return workspaceJson(repo!);
        },
        update: async (id: string, updates: Record<string, unknown>) => {
            const keys = Object.keys(MASK).filter(k => updates[k] !== undefined);
            const { repo } = await rpc.updateRepo({
                repo: { id, ...Object.fromEntries(keys.map(k => [k, updates[k]])) },
                updateMask: { paths: keys.map(k => MASK[k]) },
            });
            return { workspace: workspaceJson(repo!) };
        },
        delete: async (id: string) => { await rpc.deleteRepo({ id }); },
        discover: async (path: string) => ({ repos: (await rpc.listRepos({ discoverPath: path })).repos.map(r => ({ path: r.rootPath, name: r.name })) }),
        reportActiveWorkspace: async (req: { clientId: string; workspaceId: string | null }) =>
            ({ activeWorkspaceIds: (await rpc.reportActiveRepo({ clientId: req.clientId, repoId: req.workspaceId ?? '' })).activeRepoIds }),
    };
}
