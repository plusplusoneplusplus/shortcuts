/**
 * In-process FileService clients for server suites: the repo Explorer and
 * project files facades (`createRepoFilesFacade`, `createProjectFilesFacade`)
 * over an in-memory Connect transport, so suites written against the old
 * `/api/repos/:id/{tree,files,search,search/content,blob,entry}` and
 * `/api/repo-groups/:id/files*` routes keep their scenarios. `wire` turns a
 * call into the old `{ status, body }` answer (404 missing, 400 bad request,
 * 409 conflict).
 */

import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect';
import { FileService, createProjectFilesFacade, createRepoFilesFacade } from '@plusplusoneplusplus/coc-api';
import { registerFileService } from '../../../src/server/rpc/file-service';
import type { RepoTreeService } from '../../../src/server/repos/tree-service';
import { createProjectFileOps, type ProjectFileOps } from '../../../src/server/workspaces/project-file-ops';

export interface FileRpcDeps {
    tree?: RepoTreeService;
    isDeleteEnabled?: () => boolean;
    dataDir?: string;
    projectFiles?: ProjectFileOps;
    onPinsChanged?: (groupId: string) => void;
}

export function fileRpcClient(deps: FileRpcDeps) {
    const transport = createRouterTransport(router => registerFileService(router, {
        getLocalBaseUrl: () => 'http://127.0.0.1:1',
        repos: { tree: deps.tree ?? ({} as RepoTreeService), isDeleteEnabled: deps.isDeleteEnabled ?? (() => true) },
        projectFiles: deps.projectFiles ?? createProjectFileOps({ dataDir: deps.dataDir ?? '/nonexistent', onPinsChanged: deps.onPinsChanged }),
    }));
    return createClient(FileService, transport);
}

export const repoFilesRpc = (deps: FileRpcDeps) => createRepoFilesFacade(fileRpcClient(deps));
export const projectFilesRpc = (deps: FileRpcDeps) => createProjectFilesFacade(fileRpcClient(deps));

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.PermissionDenied]: 404,
    [Code.NotFound]: 404,
    [Code.AlreadyExists]: 409,
    [Code.Aborted]: 409,
    [Code.FailedPrecondition]: 409,
};

/** The old route's answer for a facade call: 200 + JSON, or the error's status + `{ error, code }`. */
export async function wire<T>(work: Promise<T>): Promise<{ status: number; body: T & { error?: string; code?: string } }> {
    try {
        return { status: 200, body: await work as T & { error?: string } };
    } catch (err) {
        if (!(err instanceof ConnectError)) {throw err;}
        return { status: STATUS[err.code] ?? 500, body: { error: err.rawMessage, code: Code[err.code] } as never };
    }
}

type RepoFiles = ReturnType<typeof createRepoFilesFacade>;
const flag = (q: URLSearchParams, name: string) => q.get(name) === 'true';
const num = (q: URLSearchParams, name: string) => (q.has(name) ? Number(q.get(name)) : undefined);
const globs = (q: URLSearchParams, name: string) => {
    const values = q.getAll(name).flatMap(v => v.split(',')).map(v => v.trim()).filter(Boolean);
    return values.length > 0 ? values : undefined;
};

/**
 * Runs an old repo file route (`/tree`, `/files`, `/search`, `/search/content`,
 * `/blob` GET/PUT, `/entry` DELETE; `pathAndQuery` after `/api/repos/:id`)
 * through the FileService facade and answers in that route's `{ status, body }`.
 */
export async function repoFilesWire(files: RepoFiles, repoId: string, pathAndQuery: string, method = 'GET', body?: { content?: string }) {
    const url = new URL(pathAndQuery, 'http://x');
    const q = url.searchParams;
    const p = q.get('path') ?? undefined;
    const route = `${method} ${url.pathname}`;
    switch (route) {
        case 'GET /tree': return wire(files.tree(repoId, { path: p, depth: num(q, 'depth'), showIgnored: flag(q, 'showIgnored') }));
        case 'GET /files': return wire(files.listFiles(repoId, { path: p, showIgnored: flag(q, 'showIgnored') }));
        case 'GET /search': return wire(files.searchFiles(repoId, q.get('q') ?? '', { limit: num(q, 'limit'), showIgnored: flag(q, 'showIgnored'), path: q.get('path') ?? undefined }));
        case 'GET /search/content': return wire(files.searchContent(repoId, q.get('q') ?? '', {
            path: p, caseSensitive: flag(q, 'caseSensitive'), wholeWord: flag(q, 'wholeWord'), regex: flag(q, 'regex'),
            showIgnored: flag(q, 'showIgnored'), fileScope: q.get('fileScope') === 'tracked' ? 'tracked' : undefined,
            includeUntracked: flag(q, 'includeUntracked'), include: globs(q, 'include'), exclude: globs(q, 'exclude'), limit: num(q, 'limit'),
        }));
        case 'GET /blob': return wire(files.readBlob(repoId, p ?? ''));
        case 'PUT /blob':
            if (typeof body?.content !== 'string') {return { status: 400, body: { error: 'Missing required field: content' } as never };}
            return wire(files.writeBlob(repoId, p ?? '', body.content));
        case 'DELETE /entry': return wire(files.deleteEntry(repoId, p ?? ''));
        default: throw new Error(`not a repo file route: ${route}`);
    }
}

const REPO_FILE_ROUTE = /\/api\/repos\/([^/]+)(\/(?:tree|files|search|search\/content|blob|entry))(\?.*)?$/;

/**
 * A `fetch` for suites written against the old repo file routes: those URLs are
 * answered over FileService (`repoFilesFor()` picks the facade), everything
 * else goes to the real fetch.
 */
export function fetchWithRepoFiles(repoFilesFor: () => RepoFiles): typeof fetch {
    const realFetch = globalThis.fetch;
    return (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        const m = REPO_FILE_ROUTE.exec(new URL(url).pathname + new URL(url).search);
        if (!m) {return realFetch(input, init);}
        const method = (init?.method ?? 'GET').toUpperCase();
        let body: { content?: string } | undefined;
        if (typeof init?.body === 'string') {
            try { body = JSON.parse(init.body) as { content?: string }; } catch { return new Response(JSON.stringify({ error: 'Invalid JSON body' }), { status: 400 }); }
        }
        const res = await repoFilesWire(repoFilesFor(), decodeURIComponent(m[1]), `${m[2]}${m[3] ?? ''}`, method, body);
        return new Response(JSON.stringify(res.body), { status: res.status, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
}
