/**
 * Runs a request written against the old `/api/workspaces/:ws/tasks*` and
 * `/summary` routes through FileService (TASKS root) and SettingService on the
 * same server, via the test copy of the dashboard's task files client, and answers in that wire's shape:
 * the HTTP status the route used to send and its JSON body.
 *
 * The REST task routes are gone; this keeps the task suites' scenarios
 * running end to end over the RPC.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import {
    FileService, SettingService, createCocClient, createCocTransport,
} from '@plusplusoneplusplus/coc-api';
import { TasksConflict, createTasksFilesFacade } from './tasks-files-facade';

export interface TasksWireResponse {
    status: number;
    body: string;
}

const TASKS = /^\/api\/workspaces\/([^/]+)\/(tasks|tasks\/content|tasks\/settings|tasks\/move|tasks\/archive|tasks\/undo-archive|summary)$/;

/** Whether a URL names one of the old task routes. */
export function isTasksUrl(url: string): boolean {
    return TASKS.test(new URL(url).pathname);
}

const STATUS: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400,
    [Code.PermissionDenied]: 403,
    [Code.NotFound]: 404,
    [Code.AlreadyExists]: 409,
    [Code.FailedPrecondition]: 409,
    [Code.Unavailable]: 503,
};

const json = (status: number, body?: unknown): TasksWireResponse => ({ status, body: body === undefined ? '' : JSON.stringify(body) });

export async function tasksRequest(url: string, options: { method?: string; body?: string } = {}): Promise<TasksWireResponse> {
    const parsed = new URL(url);
    const m = TASKS.exec(parsed.pathname);
    if (!m) {throw new Error(`not a tasks URL: ${url}`);}
    const ws = decodeURIComponent(m[1]);
    const route = m[2];
    const method = (options.method ?? 'GET').toUpperCase();
    const q = Object.fromEntries(parsed.searchParams);
    let body: Record<string, unknown> = {};
    if (options.body) {
        try { body = JSON.parse(options.body) as Record<string, unknown>; } catch { return json(400, { error: 'Invalid JSON body' }); }
    }
    const str = (v: unknown) => (typeof v === 'string' ? v : '');
    const transport = createCocTransport({ baseUrl: parsed.origin });
    const tasks = createTasksFilesFacade(createCocClient(FileService, transport), createCocClient(SettingService, transport));
    const missing = (name: string, where = 'field') => json(400, { error: `Missing required ${where === 'query' ? 'query parameter' : 'field'}: ${name}` });

    try {
        switch (`${method} ${route}`) {
            case 'GET summary':
                return json(200, { tasks: await tasks.getTree(ws, { showArchived: q.showArchived === 'true' }) });
            case 'GET tasks/content':
                if (!q.path) {return missing('path', 'query');}
                return json(200, await tasks.getContent(ws, q.path, q.folder ? { folder: q.folder } : undefined));
            case 'PATCH tasks/content': {
                if (!str(body.path)) {return missing('path');}
                if (typeof body.content !== 'string') {return missing('content');}
                const expectedMtime = typeof body.expectedMtime === 'number' ? body.expectedMtime : undefined;
                return json(200, await tasks.writeContent(ws, { path: str(body.path), content: body.content, expectedMtime, folderPath: str(body.folderPath) || undefined }));
            }
            case 'GET tasks/settings': {
                const s = await tasks.getSettings(ws);
                return json(200, s);
            }
            case 'PATCH tasks/settings':
                if (!Array.isArray(body.folderPaths)) {return json(400, { error: 'Body must contain folderPaths: string[]' });}
                return json(200, await tasks.updateSettings(ws, { folderPaths: body.folderPaths as string[] }));
            case 'POST tasks': {
                if (!str(body.name).trim()) {return missing('name');}
                const created = await tasks.create(ws, {
                    name: str(body.name), type: body.type === 'folder' ? 'folder' : 'file',
                    folder: str(body.folder) || undefined, parent: str(body.parent) || undefined, docType: str(body.docType) || undefined,
                });
                return json(201, created);
            }
            case 'PATCH tasks':
                if (!str(body.path)) {return missing('path');}
                if (body.status !== undefined) {return json(200, await tasks.update(ws, { path: str(body.path), status: String(body.status) }));}
                if (body.newName !== undefined) {
                    if (!str(body.newName).trim()) {return missing('newName');}
                    return json(200, await tasks.update(ws, { path: str(body.path), newName: str(body.newName) }));
                }
                return json(400, { error: 'Body must contain either "status" or "newName"' });
            case 'DELETE tasks':
                if (!str(body.path)) {return missing('path');}
                await tasks.delete(ws, { path: str(body.path), folderPath: str(body.folderPath) || undefined });
                return json(204);
            case 'POST tasks/move':
                if (!str(body.sourcePath)) {return missing('sourcePath');}
                if (typeof body.destinationFolder !== 'string') {return missing('destinationFolder');}
                return json(200, await tasks.move(ws, {
                    sourcePath: str(body.sourcePath), destinationFolder: body.destinationFolder,
                    destinationWorkspaceId: str(body.destinationWorkspaceId) || undefined,
                }));
            case 'POST tasks/archive':
                if (!str(body.path)) {return missing('path');}
                if (body.action !== 'archive' && body.action !== 'unarchive') {return json(400, { error: 'Invalid action. Must be "archive" or "unarchive"' });}
                return json(200, await tasks.archive(ws, { path: str(body.path), action: body.action, folderPath: str(body.folderPath) || undefined }));
            case 'GET tasks/undo-archive':
                return json(200, await tasks.getUndoArchiveStatus(ws));
            case 'POST tasks/undo-archive':
                return json(200, await tasks.undoArchive(ws));
            default:
                return json(404, { error: 'Not found' });
        }
    } catch (err) {
        if (err instanceof TasksConflict) {
            return json(409, { error: 'conflict', reason: err.reason, currentMtime: err.currentMtime, currentContent: err.currentContent });
        }
        if (err instanceof ConnectError) {
            return json(STATUS[err.code] ?? 500, { error: err.rawMessage });
        }
        throw err;
    }
}
