/**
 * In-process FileService clients for server suites: the repo Explorer and
 * project files facades (`createRepoFilesFacade`, `createProjectFilesFacade`)
 * over an in-memory Connect transport, so suites written against the old
 * `/api/repos/:id/{tree,files,search,search/content,search/replace,blob,entry,
 * reveal,file-identity}` and
 * `/api/repo-groups/:id/files*` routes keep their scenarios. `wire` turns a
 * call into the old `{ status, body }` answer (404 missing, 400 bad request,
 * 409 conflict).
 */

import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect';
import { FileService, createProjectFilesFacade, createRepoFilesFacade, createServerFilesFacade } from '@plusplusoneplusplus/coc-api';
import { registerFileService } from '../../../src/server/rpc/file-service';
import type { RepoTreeService } from '../../../src/server/repos/tree-service';
import { createProjectFileOps, type ProjectFileOps } from '../../../src/server/workspaces/project-file-ops';
import type { ServerFsOptions } from '../../../src/server/workspaces/server-fs';

export interface FileRpcDeps {
    tree?: RepoTreeService;
    isDeleteEnabled?: () => boolean;
    dataDir?: string;
    projectFiles?: ProjectFileOps;
    onPinsChanged?: (groupId: string) => void;
    serverFs?: ServerFsOptions;
}

export function fileRpcClient(deps: FileRpcDeps) {
    const transport = createRouterTransport(router => registerFileService(router, {
        getLocalBaseUrl: () => 'http://127.0.0.1:1',
        repos: { tree: deps.tree ?? ({} as RepoTreeService), isDeleteEnabled: deps.isDeleteEnabled ?? (() => true) },
        projectFiles: deps.projectFiles ?? createProjectFileOps({ dataDir: deps.dataDir ?? '/nonexistent', onPinsChanged: deps.onPinsChanged }),
        serverFs: deps.serverFs,
    }));
    return createClient(FileService, transport);
}

export const repoFilesRpc = (deps: FileRpcDeps) => createRepoFilesFacade(fileRpcClient(deps));
export const projectFilesRpc = (deps: FileRpcDeps) => createProjectFilesFacade(fileRpcClient(deps));
export const serverFilesRpc = (deps: FileRpcDeps) => createServerFilesFacade(fileRpcClient(deps));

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

type ReplaceBody = { query?: unknown; replacement?: unknown; files?: unknown; caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean; preserveCase?: boolean };

/** The old route's JSON body checks for `POST /search/replace` (shapes proto can't express). */
function replaceBodyError(body: ReplaceBody | undefined): string | undefined {
    if (!body || typeof body.query !== 'string' || !body.query) {return 'Missing required field: query';}
    if (!Array.isArray(body.files)) {return 'Missing required field: files';}
    for (const f of body.files as Array<{ path?: unknown; targets?: unknown }>) {
        if (!Array.isArray(f?.targets)) {return 'Each file needs "targets"';}
        for (const t of f.targets as Array<Record<string, unknown>>) {
            if (['line', 'startColumn', 'endColumn'].some(k => typeof t?.[k] !== 'number') || typeof t?.text !== 'string') {return 'Malformed target';}
        }
    }
    return undefined;
}

/**
 * Runs an old repo file route (`/tree`, `/files`, `/search`, `/search/content`,
 * `/search/replace` POST, `/blob` GET/PUT, `/entry` DELETE, `/reveal` (204),
 * `/file-identity`; `pathAndQuery` after `/api/repos/:id`) through the
 * FileService facade and answers in that route's `{ status, body }`.
 */
export async function repoFilesWire(files: RepoFiles, repoId: string, pathAndQuery: string, method = 'GET', body?: { content?: string } & ReplaceBody) {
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
        case 'POST /search/replace': {
            const invalid = replaceBodyError(body);
            if (invalid) {return { status: 400, body: { error: invalid } as never };}
            return wire(files.replaceContent(repoId, body!.query as string, typeof body!.replacement === 'string' ? body!.replacement : '', body!.files as never, body));
        }
        case 'GET /reveal': {
            const res = await wire(files.reveal(repoId, p ?? ''));
            return res.status === 200 ? { status: 204, body: undefined as never } : res;
        }
        case 'GET /file-identity': return wire(files.fileIdentity(repoId, p ?? ''));
        default: throw new Error(`not a repo file route: ${route}`);
    }
}

const REPO_FILE_ROUTE = /\/api\/repos\/([^/]+)(\/(?:tree|files|search|search\/content|search\/replace|blob|entry|reveal|file-identity))(\?.*)?$/;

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
        let body: ({ content?: string } & ReplaceBody) | undefined;
        if (typeof init?.body === 'string') {
            try { body = JSON.parse(init.body) as { content?: string } & ReplaceBody; } catch { return new Response(JSON.stringify({ error: 'Invalid JSON body' }), { status: 400 }); }
        }
        const res = await repoFilesWire(repoFilesFor(), decodeURIComponent(m[1]), `${m[2]}${m[3] ?? ''}`, method, body);
        if (res.status === 204) {return new Response(null, { status: 204 });}
        return new Response(JSON.stringify(res.body), { status: res.status, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
}
