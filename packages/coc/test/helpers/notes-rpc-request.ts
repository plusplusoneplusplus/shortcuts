/**
 * Runs a notes request written against the old `/api/workspaces/:ws/notes/*`
 * file routes (tree, content, page, path, order, search, roots, file-preview)
 * through FileService
 * on the same server, via the dashboard's facade, and answers in that wire's
 * shape: the HTTP status the route used to send and its JSON body.
 *
 * The REST notes file routes are gone; this keeps the notes suites' scenarios
 * running end to end over the RPC.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { FileService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { NotesConflict, createNotesFilesFacade } from './notes-files-facade';

export interface NotesWireResponse {
    status: number;
    body: string;
}

const NOTES = /^\/api\/workspaces\/([^/]+)\/notes\/(tree|content|page|path|order|search|roots|file-preview)$/;

/** Whether a URL names one of the old notes file routes. */
export function isNotesFileUrl(url: string): boolean {
    return NOTES.test(new URL(url).pathname);
}

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.PermissionDenied]: 403,
    [Code.NotFound]: 404,
    [Code.AlreadyExists]: 409,
    [Code.FailedPrecondition]: 409,
    [Code.Unavailable]: 503,
};

const json = (status: number, body?: unknown): NotesWireResponse => ({ status, body: body === undefined ? '' : JSON.stringify(body) });

export async function notesRequest(url: string, options: { method?: string; body?: string } = {}): Promise<NotesWireResponse> {
    const parsed = new URL(url);
    const m = NOTES.exec(parsed.pathname);
    if (!m) {throw new Error(`not a notes file URL: ${url}`);}
    const ws = decodeURIComponent(m[1]);
    const route = m[2];
    const method = (options.method ?? 'GET').toUpperCase();
    const q = Object.fromEntries(parsed.searchParams);
    let body: Record<string, unknown> = {};
    if (options.body) {
        try { body = JSON.parse(options.body) as Record<string, unknown>; } catch { return json(400, { error: 'Invalid JSON body' }); }
    }
    const root = (typeof body.root === 'string' ? body.root : q.root) || undefined;
    const str = (v: unknown) => (typeof v === 'string' ? v : '');
    const notes = createNotesFilesFacade(createCocClient(FileService, createCocTransport({ baseUrl: parsed.origin })));
    const missing = (name: string, where = 'field') => json(400, { error: `Missing required ${where === 'query' ? 'query parameter' : 'field'}: ${name}` });

    try {
        const key = `${method} ${route}`;
        switch (key) {
            case 'GET tree':
                return json(200, await notes.getTree(ws, root));
            case 'GET content':
                if (!q.path) {return missing('path', 'query');}
                return json(200, await notes.getContent(ws, q.path, root));
            case 'PUT content': {
                if (!str(body.path)) {return missing('path');}
                if (typeof body.content !== 'string') {return missing('content');}
                const expected = typeof body.expectedMtime === 'number' ? body.expectedMtime : undefined;
                return json(200, await notes.saveContent(ws, str(body.path), body.content, expected, root));
            }
            case 'POST page': {
                if (!str(body.path)) {return missing('path');}
                const type = str(body.type);
                if (!['notebook', 'section', 'page'].includes(type)) {
                    return json(400, { error: 'Missing or invalid field: type (must be notebook, section, or page)' });
                }
                return json(201, await notes.createNode(ws, str(body.path), type as 'page', root));
            }
            case 'PATCH path':
                if (!str(body.oldPath)) {return missing('oldPath');}
                if (!str(body.newPath)) {return missing('newPath');}
                return json(200, await notes.renameNode(ws, str(body.oldPath), str(body.newPath), root));
            case 'DELETE path':
                if (!q.path) {return missing('path', 'query');}
                await notes.deleteNode(ws, q.path, root);
                return json(204);
            case 'PUT order':
                if (typeof body.parentPath !== 'string') {return missing('parentPath');}
                if (!Array.isArray(body.order) || body.order.some(o => typeof o !== 'string')) {
                    return json(400, { error: 'Missing or invalid field: order (must be string[])' });
                }
                return json(200, await notes.reorder(ws, body.parentPath, body.order as string[], root));
            case 'GET search':
                if (!q.q) {return missing('q', 'query');}
                return json(200, await notes.search(ws, q.q, root));
            case 'GET roots':
                return json(200, await notes.listRoots(ws));
            case 'POST roots':
                if (typeof body.rootPath !== 'string' || !body.rootPath.trim()) {return missing('rootPath');}
                return json(201, await notes.addRoot(ws, body.rootPath));
            case 'DELETE roots':
                if (typeof body.rootPath !== 'string' || !body.rootPath.trim()) {return missing('rootPath');}
                return json(200, await notes.removeRoot(ws, body.rootPath));
            case 'GET file-preview':
                if (!q.path) {return missing('path', 'query');}
                return json(200, await notes.filePreview(ws, q.path));
            default:
                return json(404, { error: 'Not found' });
        }
    } catch (err) {
        if (err instanceof NotesConflict) {
            return json(409, { error: 'conflict', reason: err.reason, currentMtime: err.currentMtime, currentContent: err.currentContent });
        }
        if (err instanceof ConnectError) {
            return json(STATUS[err.code] ?? 500, { error: err.rawMessage });
        }
        throw err;
    }
}
