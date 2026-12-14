/**
 * Artifact and canvas records over `DocumentService`, aimed at the same
 * server (and through the same fetch) as the clone-aware `CocClient` the
 * caller holds.
 *
 * `canvasesApi(client)` and `artifactsApi(client)` keep the old REST clients'
 * method names and answers (`Canvas`, `CanvasSummary`, `ArtifactSummary`,
 * version metas) so the canvas UI keeps its result handling. Connect errors
 * throw as plain `Error`s with the server's message (and the old
 * route's HTTP `status` for 400/401/403/404); a save on a stale
 * revision throws a `RecordConflict` (`status: 409`), like the old REST 409 —
 * test it with {@link isRecordConflict}.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { DocumentService, RecordConflict, createCanvasesFacade } from '@plusplusoneplusplus/coc-api';
import type {
    Artifact,
    ArtifactSummary,
    Canvas,
    CanvasSummary,
    CanvasType,
    CanvasVersion,
    CanvasVersionMeta,
    CocClient,
    SaveCanvasRequest,
} from '@plusplusoneplusplus/coc-client';
import { targetOf } from './notesGit';
import { createRpcClient } from './rpc';

/** The HTTP status the old REST route answered for an error: 404, 401, 403, 409, else undefined. */
export function recordErrorStatus(error: unknown): number | undefined {
    if (error instanceof RecordConflict) {return 409;}
    const status = (error as { status?: unknown } | null)?.status;
    return typeof status === 'number' ? status : undefined;
}

/** Whether a save failed because the record moved on (the old REST 409). */
export function isRecordConflict(error: unknown): boolean {
    return recordErrorStatus(error) === 409;
}

const STATUS: Partial<Record<Code, number>> = {
    [Code.NotFound]: 404, [Code.Unauthenticated]: 401, [Code.PermissionDenied]: 403, [Code.InvalidArgument]: 400,
};

async function call<T>(work: () => Promise<unknown>): Promise<T> {
    try {
        return await work() as T;
    } catch (error) {
        if (error instanceof ConnectError) {
            const status = STATUS[error.code];
            throw Object.assign(new Error(error.rawMessage || error.message), status ? { status } : {});
        }
        throw error;
    }
}

function facade(client: CocClient) {
    return createCanvasesFacade(createRpcClient(DocumentService, targetOf(client)));
}

export function canvasesApi(client: CocClient) {
    const { canvases } = facade(client);
    return {
        list: (ws: string, query?: { processId?: string }) => call<CanvasSummary[]>(() => canvases.list(ws, query)),
        create: (ws: string, request: { type: CanvasType; title: string; content: string; processId?: string }) =>
            call<Canvas>(() => canvases.create(ws, request)),
        get: (ws: string, id: string) => call<Canvas>(() => canvases.get(ws, id)),
        save: (ws: string, id: string, request: SaveCanvasRequest) => call<Canvas>(() => canvases.save(ws, id, request)),
        run: (ws: string, id: string, overrides?: { query?: string; clusterUrl?: string; database?: string }) =>
            call<Canvas>(() => canvases.run(ws, id, overrides)),
        listVersions: (ws: string, id: string) => call<CanvasVersionMeta[]>(() => canvases.listVersions(ws, id)),
        getVersion: (ws: string, id: string, revision: number) => call<CanvasVersion>(() => canvases.getVersion(ws, id, revision)),
    };
}

export function artifactsApi(client: CocClient) {
    const { artifacts } = facade(client);
    return {
        list: (ws: string, query?: { processId?: string }) => call<ArtifactSummary[]>(() => artifacts.list(ws, query)),
        get: (ws: string, id: string) => call<Artifact>(() => artifacts.get(ws, id)),
    };
}
