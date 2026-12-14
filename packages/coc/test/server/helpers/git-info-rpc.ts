/**
 * The old git-info REST wire (GET /api/workspaces/:id/git-info and
 * POST /api/git-info/batch) answered through ProjectService.ListRepos (`git`),
 * in that wire's statuses and shapes (via coc-api's `createRepoGitFacade`).
 *
 * The REST routes are gone; this keeps the git-info suites' scenarios running
 * end to end over the RPC: `registerGitInfoRpcRoutes` for tests with their own
 * route table, `gitInfoWireRequest` for tests against a whole server.
 */

import { ConnectRouter, createClient, createRouterTransport, Code, ConnectError } from '@connectrpc/connect';
import { ProjectService, createCocClient, createCocTransport, createRepoGitFacade, type RepoGitFacade } from '@plusplusoneplusplus/coc-api';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { registerProjectService } from '../../../src/server/rpc/project-service';
import { sendJSON } from '../../../src/server/core/api-handler';
import { parseBodyOrReject } from '../../../src/server/shared/handler-utils';
import type { GitInfoReader } from '../../../src/server/workspaces/repo-git-summary';
import type { Route } from '../../../src/server/types';

const SINGLE = /^\/api\/workspaces\/([^/]+)\/git-info$/;
const BATCH = '/api/git-info/batch';

/** Whether a URL names the old git-info wire. */
export function isGitInfoUrl(url: string): boolean {
    const p = new URL(url, 'http://x').pathname;
    return SINGLE.test(p) || p === BATCH;
}

const STATUS: Partial<Record<Code, number>> = { [Code.InvalidArgument]: 400, [Code.NotFound]: 404, [Code.Unavailable]: 503 };

interface Wire { status: number; body: unknown }

async function answer(facade: RepoGitFacade, method: string, pathname: string, search: URLSearchParams, body: any): Promise<Wire> {
    try {
        const single = SINGLE.exec(pathname);
        if (single && method === 'GET') {
            return { status: 200, body: await facade.gitInfo(decodeURIComponent(single[1]), { refresh: search.get('refresh') === 'true' }) };
        }
        if (pathname === BATCH && method === 'POST') {
            if (!Array.isArray(body?.workspaceIds)) {return { status: 400, body: { error: 'Missing required fields: workspaceIds' } };}
            return { status: 200, body: await facade.gitInfoBatch(body.workspaceIds, { refresh: body.refresh === true, trigger: typeof body.trigger === 'string' ? body.trigger : undefined }) };
        }
        return { status: 404, body: { error: 'Not found' } };
    } catch (error) {
        if (!(error instanceof ConnectError)) {throw error;}
        return { status: STATUS[error.code] ?? 500, body: { error: error.rawMessage } };
    }
}

/** Registers the old git-info routes on a test's own route table, answered over the RPC. */
export function registerGitInfoRpcRoutes(routes: Route[], deps: { store: ProcessStore; dataDir?: string; gitInfo?: GitInfoReader }): void {
    const transport = createRouterTransport((router: ConnectRouter) => {
        registerProjectService(router, { dataDir: deps.dataDir ?? '', store: deps.store, gitInfo: deps.gitInfo });
    });
    const facade = createRepoGitFacade(createClient(ProjectService, transport));
    const handler: Route['handler'] = async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        const body = req.method === 'POST' ? await parseBodyOrReject(req, res) : undefined;
        if (body === null) {return;}
        const out = await answer(facade, req.method ?? 'GET', url.pathname, url.searchParams, body);
        sendJSON(res, out.status, out.body);
    };
    routes.push({ method: 'GET', pattern: SINGLE, handler });
    routes.push({ method: 'POST', pattern: BATCH, handler });
}

/** Runs an old git-info request against a whole server's RPC. */
export async function gitInfoWireRequest(url: string, options: { method?: string; body?: string } = {}): Promise<{ status: number; body: string; json: () => any }> {
    const parsed = new URL(url);
    const facade = createRepoGitFacade(createCocClient(ProjectService, createCocTransport({ baseUrl: parsed.origin })));
    const out = await answer(facade, (options.method ?? 'GET').toUpperCase(), parsed.pathname, parsed.searchParams, options.body ? JSON.parse(options.body) : undefined);
    const text = JSON.stringify(out.body);
    return { status: out.status, body: text, json: () => JSON.parse(text) };
}
