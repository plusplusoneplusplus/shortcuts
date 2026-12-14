/**
 * Registers all /api/repos/* REST endpoints for browsing
 * registered workspace repositories.
 *
 * GET  /api/repos                        — list all repos
 * GET  /api/repos/:repoId/tree           — list directory entries
 * GET  /api/repos/:repoId/files          — list all files recursively
 * GET  /api/repos/:repoId/search         — fuzzy file-path search (?path= scopes to a folder)
 * GET  /api/repos/:repoId/search/content — full-text search across file contents
 * POST /api/repos/:repoId/search/replace — rewrite matched spans from a search
 * GET  /api/repos/:repoId/blob           — read file content
 * PUT  /api/repos/:repoId/blob           — write file content
 * DELETE /api/repos/:repoId/entry        — guarded permanent deletion (default off)
 * GET  /api/repos/:repoId/reveal         — reveal file/folder in OS file manager
 */

import * as url from 'url';
import { resolveFileIdentity } from '../language-servers/file-identity';
import * as path from 'path';
import * as child_process from 'child_process';
import type { ServerResponse } from 'http';
import type { Route } from '../types';
import { sendJson, send400, send404, send500, readJsonBody } from '../router';
import { RepoTreeService, TrackedContentSearchUnavailableError } from './tree-service';
import { CONTENT_SEARCH_MAX_RESULTS } from './types';
import type { NativeRepoReplaceFile } from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { ExplorerDeleteError } from '@plusplusoneplusplus/coc-client';

// ============================================================================
// Helpers
// ============================================================================

interface ParsedRepoRequest {
    repoId: string;
    path: string;
}

/**
 * Extract and validate repoId + path from an incoming request.
 * Returns undefined and sends an error response if validation fails.
 */
function parseRepoRequest(
    res: ServerResponse,
    match: RegExpMatchArray | undefined,
    query: url.UrlWithParsedQuery['query'],
    options: { pathRequired: boolean; pathDefault?: string },
): ParsedRepoRequest | undefined {
    const repoId = decodeURIComponent(match![1]);

    const rawPath = typeof query.path === 'string' ? query.path : undefined;

    if (options.pathRequired && !rawPath) {
        send400(res, 'Missing required query parameter: path');
        return undefined;
    }

    const resolvedPath = rawPath ?? options.pathDefault ?? '.';

    if (resolvedPath.split('/').includes('..') || resolvedPath.split('\\').includes('..')) {
        send400(res, 'Invalid path: directory traversal not allowed');
        return undefined;
    }

    return { repoId, path: resolvedPath };
}

/** The repo's live root, or undefined once a 404 has been sent for an unregistered repo. */
async function knownRepoRoot(svc: RepoTreeService, res: ServerResponse, repoId: string): Promise<string | undefined> {
    const repoRoot = await svc.resolveRepoRoot(repoId);
    if (!repoRoot) send404(res, `Unknown repo: ${repoId}`);
    return repoRoot;
}

/** A missing listing target is a 404; anything else is a server failure. */
function sendListingError(res: ServerResponse, err: unknown): void {
    if (err instanceof Error && (err.message.includes('does not exist') || err.message.includes('not found'))) {
        send404(res, `Path not found: ${err.message}`);
    } else {
        send500(res, err instanceof Error ? err.message : String(err));
    }
}

/** The JSON body of a replace request, before validation. */
interface ReplaceBody {
    query?: unknown;
    replacement?: string;
    files?: unknown;
    caseSensitive?: unknown;
    wholeWord?: unknown;
    regex?: unknown;
    preserveCase?: unknown;
}

/**
 * Validate a replace body's shape.
 *
 * Strict on purpose: this endpoint writes to disk, and a malformed target
 * (a missing column, a line number that is not a number) would otherwise reach
 * the engine as `undefined` and be reported as a stale file rather than as the
 * client bug it is.
 *
 * @returns an error message, or undefined when the body is usable.
 */
function validateReplaceBody(body: ReplaceBody): string | undefined {
    if (typeof body.query !== 'string' || body.query === '') {
        return 'Missing required field: query';
    }
    if (body.replacement !== undefined && typeof body.replacement !== 'string') {
        return 'Field "replacement" must be a string';
    }
    if (!Array.isArray(body.files)) {
        return 'Missing required field: files';
    }
    for (const file of body.files as unknown[]) {
        const entry = file as { path?: unknown; targets?: unknown };
        if (typeof entry?.path !== 'string' || entry.path === '') {
            return 'Each file needs a non-empty "path"';
        }
        if (entry.path.split('/').includes('..') || entry.path.split('\\').includes('..')) {
            return 'Invalid path: directory traversal not allowed';
        }
        if (!Array.isArray(entry.targets) || entry.targets.length === 0) {
            return `File "${entry.path}" needs at least one target`;
        }
        for (const target of entry.targets as unknown[]) {
            const t = target as Record<string, unknown>;
            if (typeof t?.line !== 'number' || t.line < 1) return 'Each target needs a one-based "line"';
            if (typeof t.text !== 'string') return 'Each target needs the matched line\'s "text"';
            if (typeof t.startColumn !== 'number' || typeof t.endColumn !== 'number') {
                return 'Each target needs "startColumn" and "endColumn"';
            }
        }
    }
    return undefined;
}

type Query = url.UrlWithParsedQuery['query'];

/** A `'true'`/`'false'` query flag. Anything but `'true'` is false. */
function boolParam(query: Query, name: string): boolean {
    return query[name] === 'true';
}

/**
 * A repeatable glob parameter.
 *
 * Accepted both repeated (`include=a&include=b`) and comma-joined
 * (`include=a,b`) because `buildQueryString` in coc-client serializes arrays
 * the second way — a glob containing a literal comma is not supportable and
 * not worth the ambiguity.
 */
function globParam(query: Query, name: string): string[] | undefined {
    const raw = query[name];
    if (raw === undefined) return undefined;
    const values = (Array.isArray(raw) ? raw : [raw])
        .flatMap(value => value.split(','))
        .map(value => value.trim())
        .filter(value => value.length > 0);
    return values.length > 0 ? values : undefined;
}

// ============================================================================
// Registration
// ============================================================================

/**
 * Mutates the `routes` array in-place.
 *
 * @param dataDir - CoC data directory (e.g. ~/.coc)
 * @param service - Shared RepoTreeService instance (singleton)
 */
export function registerRepoRoutes(routes: Route[], dataDir: string, service?: RepoTreeService, store?: ProcessStore, isDeleteEnabled: () => boolean = () => false): void {
    const svc = service ?? new RepoTreeService(dataDir, undefined, store);

    routes.push({
        method: 'DELETE',
        pattern: /^\/api\/repos\/([^/]+)\/entry$/,
        handler: async (req, res, match) => {
            const fail = (status: number, code: ExplorerDeleteError['code'], error: string, removedEntries = 0) =>
                sendJson(res, { error, code, partial: removedEntries > 0, removedEntries } satisfies ExplorerDeleteError, status);
            if (!isDeleteEnabled()) {
                fail(404, 'EXPLORER_DELETE_DISABLED', 'Explorer deletion is disabled on this server');
                return;
            }
            try {
                const repoId = decodeURIComponent(match![1]);
                const query = url.parse(req.url ?? '', true).query;
                if (typeof query.path !== 'string' || query.path.length === 0) {
                    fail(400, 'INVALID_DELETE_PATH', 'Missing required query parameter: path');
                    return;
                }
                if (!await svc.resolveDeletionRoot(repoId)) {
                    fail(404, 'ENTRY_NOT_FOUND', 'Unknown or non-physical workspace');
                    return;
                }
                await svc.deleteEntry(repoId, query.path);
                sendJson(res, { success: true });
            } catch (err) {
                const error = err as { code?: string; removedEntries?: number; message?: string };
                const count = error?.removedEntries;
                const removed = typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : 0;
                const code = error?.code;
                const message = error?.message ?? String(err);
                if (code === 'INVALID_DELETE_PATH' || err instanceof URIError) {
                    fail(400, 'INVALID_DELETE_PATH', message, removed);
                } else if (code === 'ENTRY_NOT_FOUND' || message.startsWith('Repo not found:')) {
                    fail(404, 'ENTRY_NOT_FOUND', message, removed);
                } else if (code === 'ENTRY_CHANGED' || code === 'Closing') {
                    fail(409, 'ENTRY_CHANGED', message, removed);
                } else {
                    fail(500, 'DELETE_IO_ERROR', message, removed);
                }
            }
        },
    });

    // -- List repos ----------------------------------------------------------

    routes.push({
        method: 'GET',
        pattern: '/api/repos',
        handler: async (_req, res) => {
            try {
                const repos = await svc.listRepos();
                sendJson(res, repos);
            } catch (err) {
                send500(res, err instanceof Error ? err.message : String(err));
            }
        },
    });

    // -- List directory -------------------------------------------------------

    routes.push({
        method: 'GET',
        pattern: /^\/api\/repos\/([^/]+)\/tree$/,
        handler: async (req, res, match) => {
            try {
                const parsedUrl = url.parse(req.url ?? '', true);
                const parsed = parseRepoRequest(res, match, parsedUrl.query, {
                    pathRequired: false,
                    pathDefault: '.',
                });
                if (!parsed) return;

                if (!await knownRepoRoot(svc, res, parsed.repoId)) return;

                const showIgnored = parsedUrl.query.showIgnored === 'true';
                const rawDepth = parseInt(String(parsedUrl.query.depth ?? '1'), 10);
                const depth = Math.min(Math.max(isNaN(rawDepth) ? 1 : rawDepth, 1), 5);
                const result = await svc.listDirectoryDeep(parsed.repoId, parsed.path, depth, { showIgnored });
                sendJson(res, result);
            } catch (err) {
                sendListingError(res, err);
            }
        },
    });

    // -- List all files (recursive) -------------------------------------------

    routes.push({
        method: 'GET',
        pattern: /^\/api\/repos\/([^/]+)\/files$/,
        handler: async (req, res, match) => {
            try {
                const parsedUrl = url.parse(req.url ?? '', true);
                const parsed = parseRepoRequest(res, match, parsedUrl.query, {
                    pathRequired: false,
                    pathDefault: '.',
                });
                if (!parsed) return;

                if (!await knownRepoRoot(svc, res, parsed.repoId)) return;

                const showIgnored = parsedUrl.query.showIgnored === 'true';
                const result = await svc.listFilesRecursive(parsed.repoId, parsed.path, { showIgnored });
                sendJson(res, result);
            } catch (err) {
                sendListingError(res, err);
            }
        },
    });

    // -- Search files (fuzzy) -------------------------------------------------

    routes.push({
        method: 'GET',
        pattern: /^\/api\/repos\/([^/]+)\/search$/,
        handler: async (req, res, match) => {
            try {
                const parsedUrl = url.parse(req.url ?? '', true);
                const repoId = decodeURIComponent(match![1]);

                const q = typeof parsedUrl.query.q === 'string' ? parsedUrl.query.q : '';
                if (!q) {
                    send400(res, 'Missing required query parameter: q');
                    return;
                }

                const rawLimit = parseInt(String(parsedUrl.query.limit ?? '50'), 10);
                const limit = isNaN(rawLimit) ? 50 : Math.min(Math.max(rawLimit, 1), 200);
                const showIgnored = parsedUrl.query.showIgnored === 'true';
                const folder = typeof parsedUrl.query.path === 'string' ? parsedUrl.query.path : undefined;

                if (!await knownRepoRoot(svc, res, repoId)) return;

                const result = await svc.searchFiles(repoId, q, { limit, showIgnored, path: folder });
                sendJson(res, result);
            } catch (err) {
                send500(res, err instanceof Error ? err.message : String(err));
            }
        },
    });

    // -- Search file contents -------------------------------------------------

    routes.push({
        method: 'GET',
        pattern: /^\/api\/repos\/([^/]+)\/search\/content$/,
        handler: async (req, res, match) => {
            try {
                const parsedUrl = url.parse(req.url ?? '', true);
                const parsed = parseRepoRequest(res, match, parsedUrl.query, {
                    pathRequired: false,
                    pathDefault: '.',
                });
                if (!parsed) return;

                const q = typeof parsedUrl.query.q === 'string' ? parsedUrl.query.q : '';
                if (!q) {
                    send400(res, 'Missing required query parameter: q');
                    return;
                }

                if (!await knownRepoRoot(svc, res, parsed.repoId)) return;

                const rawLimit = parseInt(String(parsedUrl.query.limit ?? CONTENT_SEARCH_MAX_RESULTS), 10);
                const limit = isNaN(rawLimit)
                    ? CONTENT_SEARCH_MAX_RESULTS
                    : Math.min(Math.max(rawLimit, 1), CONTENT_SEARCH_MAX_RESULTS);
                const fileScope = parsedUrl.query.fileScope;
                if (fileScope !== undefined && fileScope !== 'tracked') {
                    send400(res, 'Invalid fileScope: expected "tracked"');
                    return;
                }

                const result = await svc.searchContent(parsed.repoId, q, {
                    path: parsed.path,
                    caseSensitive: boolParam(parsedUrl.query, 'caseSensitive'),
                    wholeWord: boolParam(parsedUrl.query, 'wholeWord'),
                    regex: boolParam(parsedUrl.query, 'regex'),
                    showIgnored: boolParam(parsedUrl.query, 'showIgnored'),
                    fileScope,
                    includeUntracked: boolParam(parsedUrl.query, 'includeUntracked'),
                    include: globParam(parsedUrl.query, 'include'),
                    exclude: globParam(parsedUrl.query, 'exclude'),
                    limit,
                });
                if (req.aborted || res.destroyed) return;
                sendJson(res, result);
            } catch (err) {
                if (req.aborted || res.destroyed) return;
                const message = err instanceof Error ? err.message : String(err);
                // The addon reports a bad regex, an escaping path or a
                // malformed include/exclude glob as InvalidArg — the caller's
                // mistake, not a server failure.
                if ((err as { code?: unknown } | null)?.code === 'InvalidArg') {
                    send400(res, message);
                } else if (err instanceof TrackedContentSearchUnavailableError) {
                    sendJson(res, { error: message, code: err.code }, 409);
                } else if (/not found/i.test(message)) {
                    send404(res, message);
                } else {
                    send500(res, message);
                }
            }
        },
    });

    // -- Replace in search results -------------------------------------------

    routes.push({
        method: 'POST',
        pattern: /^\/api\/repos\/([^/]+)\/search\/replace$/,
        handler: async (req, res, match) => {
            try {
                const repoId = decodeURIComponent(match![1]);

                let body: ReplaceBody;
                try {
                    body = await readJsonBody<ReplaceBody>(req);
                } catch {
                    send400(res, 'Invalid JSON body');
                    return;
                }

                const invalid = validateReplaceBody(body);
                if (invalid) {
                    send400(res, invalid);
                    return;
                }

                if (!await knownRepoRoot(svc, res, repoId)) return;

                const result = await svc.replaceContent(
                    repoId,
                    body.query as string,
                    body.replacement ?? '',
                    body.files as NativeRepoReplaceFile[],
                    {
                        caseSensitive: body.caseSensitive === true,
                        wholeWord: body.wholeWord === true,
                        regex: body.regex === true,
                        preserveCase: body.preserveCase === true,
                    },
                );
                sendJson(res, result);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                // A bad query or an escaping path is the caller's mistake.
                if ((err as { code?: unknown } | null)?.code === 'InvalidArg' || /Path traversal/i.test(message)) {
                    send400(res, message);
                } else if (/not found/i.test(message)) {
                    send404(res, message);
                } else {
                    send500(res, message);
                }
            }
        },
    });

    // Resolve spelling on this workspace's filesystem; never infer it from OS.
    routes.push({
        method: 'GET',
        pattern: /^\/api\/repos\/([^/]+)\/file-identity$/,
        handler: async (req, res, match) => {
            try {
                const parsed = parseRepoRequest(res, match, url.parse(req.url ?? '', true).query, { pathRequired: true });
                if (!parsed) return;
                const root = await knownRepoRoot(svc, res, parsed.repoId);
                if (!root) return;
                sendJson(res, { path: resolveFileIdentity(root, parsed.path) });
            } catch {
                send400(res, 'Cannot confirm file identity. Retry opening the file.');
            }
        },
    });

    // -- Read blob ------------------------------------------------------------

    routes.push({
        method: 'GET',
        pattern: /^\/api\/repos\/([^/]+)\/blob$/,
        handler: async (req, res, match) => {
            try {
                const parsedUrl = url.parse(req.url ?? '', true);
                const parsed = parseRepoRequest(res, match, parsedUrl.query, {
                    pathRequired: true,
                });
                if (!parsed) return;

                if (!await knownRepoRoot(svc, res, parsed.repoId)) return;

                const blob = await svc.readBlob(parsed.repoId, parsed.path);

                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(blob));
            } catch (err) {
                // A directory (such as an untracked nested repo) is a bad request, not a server error.
                if (err instanceof Error && err.message.startsWith('Not a file')) {
                    send400(res, err.message);
                } else if (err instanceof Error && (err.message.includes('not found') || err.message.includes('File not found'))) {
                    send404(res, `Path not found: ${err.message}`);
                } else {
                    send500(res, err instanceof Error ? err.message : String(err));
                }
            }
        },
    });

    // -- Write blob -----------------------------------------------------------

    routes.push({
        method: 'PUT',
        pattern: /^\/api\/repos\/([^/]+)\/blob$/,
        handler: async (req, res, match) => {
            try {
                const parsedUrl = url.parse(req.url ?? '', true);
                const parsed = parseRepoRequest(res, match, parsedUrl.query, {
                    pathRequired: true,
                });
                if (!parsed) return;

                let body: { content?: string };
                try {
                    body = await readJsonBody<{ content?: string }>(req);
                } catch {
                    send400(res, 'Invalid JSON body');
                    return;
                }

                if (body.content === undefined || body.content === null) {
                    send400(res, 'Missing required field: content');
                    return;
                }

                if (typeof body.content !== 'string') {
                    send400(res, 'Field "content" must be a string');
                    return;
                }

                if (!await knownRepoRoot(svc, res, parsed.repoId)) return;

                await svc.writeBlob(parsed.repoId, parsed.path, body.content);
                sendJson(res, { success: true });
            } catch (err) {
                if (err instanceof Error && err.message.includes('Path traversal')) {
                    send400(res, err.message);
                } else {
                    send500(res, err instanceof Error ? err.message : String(err));
                }
            }
        },
    });

    // -- Reveal in OS file manager --------------------------------------------

    routes.push({
        method: 'GET',
        pattern: /^\/api\/repos\/([^/]+)\/reveal$/,
        handler: async (req, res, match) => {
            try {
                const parsedUrl = url.parse(req.url ?? '', true);
                const parsed = parseRepoRequest(res, match, parsedUrl.query, {
                    pathRequired: true,
                });
                if (!parsed) return;

                const repoRoot = await knownRepoRoot(svc, res, parsed.repoId);
                if (!repoRoot) return;

                const absPath = path.resolve(repoRoot, parsed.path);
                const normalizedRepo = path.resolve(repoRoot);
                if (!absPath.startsWith(normalizedRepo + path.sep) && absPath !== normalizedRepo) {
                    send400(res, 'Invalid path: directory traversal not allowed');
                    return;
                }

                const platform = process.platform;
                if (platform === 'win32') {
                    child_process.spawn('explorer.exe', [`/select,${absPath}`], { detached: true, stdio: 'ignore' });
                } else if (platform === 'darwin') {
                    child_process.spawn('open', ['-R', absPath], { detached: true, stdio: 'ignore' });
                } else {
                    // Linux: open parent directory (best-effort)
                    const parentDir = path.dirname(absPath);
                    child_process.spawn('xdg-open', [parentDir], { detached: true, stdio: 'ignore' });
                }

                res.writeHead(204);
                res.end();
            } catch (err) {
                send500(res, err instanceof Error ? err.message : String(err));
            }
        },
    });
}
