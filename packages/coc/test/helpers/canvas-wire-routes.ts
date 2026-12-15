/**
 * The old `/api/workspaces/:ws/canvases*` and `/artifacts*` JSON routes,
 * served for tests over FileService artifacts roots: each request goes through the
 * dashboard's records client (test copy, `createCanvasesFacade`) to an in-memory
 * FileService on the given mutation service, and answers in the old
 * wire's shape and status.
 *
 * The REST record routes are gone; this keeps the canvas route suites'
 * scenarios running end to end over the RPC.
 */

import type * as http from 'http';
import { Code, ConnectError, createRouterTransport, createClient } from '@connectrpc/connect';
import { FileService } from '@plusplusoneplusplus/coc-api';
import { RecordConflict, createCanvasesFacade } from './canvases-facade';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { parseBody, sendError, sendJSON } from '../../src/server/core/api-handler';
import type { CanvasMutationService } from '../../src/server/canvas/canvas-mutation-service';
import { createArtifactFiles } from '../../src/server/rpc/artifact-files';
import type { Route } from '../../src/server/types';

const STATUS: Partial<Record<Code, number>> = {
    [Code.NotFound]: 404,
    [Code.InvalidArgument]: 400,
    [Code.Internal]: 500,
};

/** The facade over an in-memory FileService artifacts root on `mutations`. */
export function canvasFacadeFor(mutations: CanvasMutationService, processStore?: ProcessStore) {
    const artifacts = createArtifactFiles({
        store: processStore ?? ({ getProcess: async () => undefined } as unknown as ProcessStore),
        canvases: mutations,
    });
    const { deleteFile: _d, searchFiles: _s, ...served } = artifacts;
    const transport = createRouterTransport(router => router.service(FileService, served));
    return createCanvasesFacade(createClient(FileService, transport));
}

export function registerCanvasWireRoutes(routes: Route[], mutations: CanvasMutationService, processStore?: ProcessStore): CanvasMutationService {
    const { canvases, artifacts } = canvasFacadeFor(mutations, processStore);

    const handle = (method: string, pattern: RegExp, run: (match: RegExpMatchArray, req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>) => {
        routes.push({
            method, pattern,
            handler: async (req, res, match) => {
                try {
                    await run(match!, req, res);
                } catch (error) {
                    if (error instanceof ConnectError) {
                        const status = error.code === Code.FailedPrecondition
                            ? (/turned off/.test(error.rawMessage) ? 404 : 400)
                            : STATUS[error.code] ?? 500;
                        sendError(res, status, error.rawMessage);
                        return;
                    }
                    throw error;
                }
            },
        });
    };
    const ids = (m: RegExpMatchArray) => [decodeURIComponent(m[1]), decodeURIComponent(m[2] ?? '')] as const;
    const processIdOf = (req: http.IncomingMessage) => new URL(req.url!, 'http://x').searchParams.get('processId') ?? undefined;

    handle('GET', /^\/api\/workspaces\/([^/]+)\/canvases$/, async (m, req, res) => {
        const processId = processIdOf(req);
        sendJSON(res, 200, { canvases: await canvases.list(ids(m)[0], processId ? { processId } : undefined) });
    });
    handle('POST', /^\/api\/workspaces\/([^/]+)\/canvases$/, async (m, req, res) => {
        const body = await parseBody(req) as { type?: string; title?: string; content?: string; processId?: string };
        if (body.type === 'kusto' && typeof body.content !== 'string') {return sendError(res, 400, 'content is required');}
        sendJSON(res, 201, { canvas: await canvases.create(ids(m)[0], {
            type: body.type ?? '', title: body.title ?? '', content: body.content ?? '',
            ...(typeof body.processId === 'string' ? { processId: body.processId } : {}),
        }) });
    });
    handle('GET', /^\/api\/workspaces\/([^/]+)\/artifacts$/, async (m, req, res) => {
        const processId = processIdOf(req);
        sendJSON(res, 200, { artifacts: await artifacts.list(ids(m)[0], processId ? { processId } : undefined) });
    });
    handle('POST', /^\/api\/workspaces\/([^/]+)\/canvases\/([^/]+)\/run$/, async (m, req, res) => {
        const [ws, id] = ids(m);
        try {
            sendJSON(res, 200, { canvas: await canvases.run(ws, id, await parseBody(req) as { query?: string }) });
        } catch (error) {
            if (!(error instanceof RecordConflict)) {throw error;}
            const current = await canvases.get(ws, id).catch(() => null);
            sendJSON(res, 409, { error: 'revision-conflict', currentRevision: current?.revision, canvas: current });
        }
    });
    for (const [segment, key] of [['canvases', 'canvas'], ['artifacts', 'artifact']] as const) {
        const read = segment === 'canvases' ? canvases.get : artifacts.get;
        handle('GET', new RegExp(`^/api/workspaces/([^/]+)/${segment}/([^/]+)$`), async (m, _req, res) => {
            sendJSON(res, 200, { [key]: await read(...ids(m)) });
        });
        handle('PUT', new RegExp(`^/api/workspaces/([^/]+)/${segment}/([^/]+)$`), async (m, req, res) => {
            const [ws, id] = ids(m);
            const body = await parseBody(req) as { content?: string; title?: string; expectedRevision?: number };
            try {
                await canvases.save(ws, id, body);
                sendJSON(res, 200, { [key]: await read(ws, id) });
            } catch (error) {
                if (!(error instanceof RecordConflict)) {throw error;}
                const current = await read(ws, id).catch(() => null);
                sendJSON(res, 409, { error: 'revision-conflict', currentRevision: current?.revision, [key]: current });
            }
        });
        handle('GET', new RegExp(`^/api/workspaces/([^/]+)/${segment}/([^/]+)/versions$`), async (m, _req, res) => {
            sendJSON(res, 200, { versions: await canvases.listVersions(...ids(m)) });
        });
        handle('GET', new RegExp(`^/api/workspaces/([^/]+)/${segment}/([^/]+)/versions/(\\d+)$`), async (m, _req, res) => {
            sendJSON(res, 200, { version: await canvases.getVersion(...ids(m), Number(m[3])) });
        });
    }
    return mutations;
}
