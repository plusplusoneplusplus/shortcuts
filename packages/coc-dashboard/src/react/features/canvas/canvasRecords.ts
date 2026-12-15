/**
 * Artifact and canvas records over FileService artifacts roots, aimed at the same
 * server (and through the same fetch) as the clone-aware `CocClient` the
 * caller holds.
 *
 * `canvasesApi(client)` keeps the old REST client's method names and answers
 * (`Canvas`, `CanvasSummary`, version metas) so the canvas UI keeps its result
 * handling; artifact lists are proto files ({@link listArtifactFiles}). Connect errors
 * throw as plain `Error`s with the server's message (and the old
 * route's HTTP `status` for 400/401/403/404); a save on a stale
 * revision throws a `RecordConflict` (`status: 409`), like the old REST 409 —
 * test it with {@link isRecordConflict}.
 */

import { Code, ConnectError, type Client } from '@connectrpc/connect';
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import {
    ChatService, ExtensionKind, ExtensionService, FileService, RootKind, parseDocumentId, recordDocumentId, type File,
} from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '../../api/coc-client';
import type { Canvas, CanvasSummary, CanvasType, CanvasVersion, CanvasVersionMeta, SaveCanvasRequest } from '@plusplusoneplusplus/coc-shared/coc';
import { rpcTargetOf as targetOf, createRpcClient } from '../../api/rpc';

export type RecordEditor = 'ai' | 'user';

/** A record as `GET /canvases` listed it. */
export interface CanvasRecordSummary {
    id: string;
    workspaceId: string;
    title: string;
    /** "markdown", "code", "excalidraw", "html", "image", "kusto" or "copilot-extension". */
    type: string;
    language?: string;
    mimeType?: string;
    revision: number;
    createdAt: string;
    updatedAt: string;
    processId?: string;
    lastEditor: RecordEditor;
}

export interface CanvasRecordFull extends CanvasRecordSummary {
    content: string;
}

export interface RecordVersionMeta {
    revision: number;
    title: string;
    editor: RecordEditor;
    updatedAt: string;
}

export interface RecordVersion extends RecordVersionMeta {
    content: string;
}

/** A save based on a stale revision (the old REST 409). */
export class RecordConflict extends Error {
    readonly status = 409;
    constructor(message: string) {
        super(message);
        this.name = 'RecordConflict';
    }
}

const iso = (t: Timestamp | undefined) => (t ? timestampDate(t).toISOString() : '');
const editorOf = (value: string): RecordEditor => (value === 'ai' ? 'ai' : 'user');

/** The REST record summary of an artifacts root's file (an artifact or canvas). */
function canvasRecordOf(f: File): CanvasRecordSummary {
    const ref = parseDocumentId(f.path);
    const d = f.document;
    const format = d?.format ?? '';
    const svg = format === 'svg';
    return {
        id: ref?.artifactId ?? f.path, workspaceId: ref?.workspaceId ?? '', title: f.name, type: svg ? 'code' : format,
        ...(d?.language || svg ? { language: d?.language || 'svg' } : {}),
        ...(d?.mimeType ? { mimeType: d.mimeType } : {}),
        revision: Number(f.revision) || 0, createdAt: iso(d?.createdAt || f.updatedAt), updatedAt: iso(f.updatedAt),
        ...(d?.chatId ? { processId: d.chatId } : {}),
        lastEditor: editorOf(d?.lastEditor ?? ''),
    };
}

async function conflictAware<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof ConnectError && error.code === Code.Aborted) {throw new RecordConflict(error.rawMessage);}
        throw error;
    }
}

function createCanvasesFacade(rpc: Client<typeof FileService>) {
    const id = recordDocumentId;
    /** The artifacts root of one workspace (repo, project group or global), optionally one chat's records. */
    const root = (workspaceId = '', processId?: string) => ({ kind: RootKind.ARTIFACTS, id: workspaceId, name: processId ?? '' });
    const full = (f: File | undefined, content: string): CanvasRecordFull => ({ ...canvasRecordOf(f!), content });
    const get = async (workspaceId: string, recordId: string): Promise<CanvasRecordFull> => {
        const got = await rpc.getFile({ root: root(), path: id(workspaceId, recordId) });
        return full(got.file, got.content);
    };
    const listVersions = async (workspaceId: string, recordId: string): Promise<RecordVersionMeta[]> =>
        (await rpc.listFiles({ root: root(), path: id(workspaceId, recordId), versions: true })).files.map(f => ({
            revision: Number(f.revision) || 0, title: f.name, editor: editorOf(f.document?.lastEditor ?? ''), updatedAt: iso(f.updatedAt),
        }));
    const getVersion = async (workspaceId: string, recordId: string, revision: number): Promise<RecordVersion> => {
        const got = await rpc.getFile({ root: root(), path: id(workspaceId, recordId), revision: String(revision) });
        const f = got.file!;
        return { revision: Number(f.revision) || revision, title: f.name, editor: editorOf(f.document?.lastEditor ?? ''), updatedAt: iso(f.updatedAt), content: got.content };
    };
    const save = (workspaceId: string, recordId: string, request: { content?: string; expectedRevision?: number; title?: string }) => conflictAware(async () => {
        const paths = [...(request.content !== undefined ? ['content'] : []), ...(request.title !== undefined ? ['name'] : [])];
        if (!paths.length) {throw new ConnectError('Provide content or title', Code.InvalidArgument);}
        const updated = await rpc.updateFile({
            root: root(), path: id(workspaceId, recordId), content: request.content ?? '', file: { name: request.title ?? '' }, updateMask: { paths },
            baseRevision: request.expectedRevision !== undefined ? String(request.expectedRevision) : '',
        });
        // The update answers without content: a title-only save reads it back.
        return request.content !== undefined ? full(updated.file, request.content) : get(workspaceId, recordId);
    });

    const canvases = {
        /** Every record of the workspace (artifacts and canvases), newest first. */
        async list(workspaceId: string, query?: { processId?: string }): Promise<CanvasRecordSummary[]> {
            const [artifacts, live] = await Promise.all([false, true].map(canvases =>
                rpc.listFiles({ root: root(workspaceId, query?.processId), canvases })));
            const time = (r: CanvasRecordSummary) => Date.parse(r.updatedAt) || 0;
            return [...artifacts.files, ...live.files].map(canvasRecordOf).sort((a, b) => time(b) - time(a));
        },
        /** A new Markdown artifact (`type: 'markdown'`) or, with Kusto on, a Kusto canvas (`type: 'kusto'`). */
        async create(workspaceId: string, request: { type: string; title: string; content: string; processId?: string }): Promise<CanvasRecordFull> {
            const kusto = request.type === 'kusto';
            if (!kusto && request.type !== 'markdown') {throw new ConnectError('Only Markdown artifacts and Kusto canvases can be created here', Code.InvalidArgument);}
            const created = await rpc.createFile({
                root: root(workspaceId, request.processId), format: kusto ? 'kusto' : 'markdown', name: request.title, content: request.content,
            });
            return full(created.file, request.content);
        },
        get,
        save,
        /** Runs a Kusto canvas's query, optionally replacing the stored query, cluster or database first. */
        run: (workspaceId: string, recordId: string, overrides?: { query?: string; clusterUrl?: string; database?: string }) => conflictAware(async () => {
            const ran = await rpc.runCanvas({ root: root(), path: id(workspaceId, recordId), op: { case: 'kusto', value: { ...overrides } } });
            return full(ran.file, ran.content);
        }),
        listVersions,
        getVersion,
    };

    return { canvases };
}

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
    // Unimplemented: a server from before the RPC (the old route's 404).
    [Code.NotFound]: 404, [Code.Unimplemented]: 404, [Code.Unauthenticated]: 401, [Code.PermissionDenied]: 403, [Code.InvalidArgument]: 400,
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
    return createCanvasesFacade(createRpcClient(FileService, targetOf(client)));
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

/**
 * The artifacts (not live canvases) of a workspace, or of one chat in it, as
 * proto files of its ARTIFACTS root: `name` is the title, `document` carries
 * the format, language and making chat; {@link artifactIdOf} gives the record id.
 */
export function listArtifactFiles(client: CocClient, workspaceId: string, processId?: string): Promise<File[]> {
    return call<File[]>(async () => (await createRpcClient(FileService, targetOf(client)).listFiles({
        root: { kind: RootKind.ARTIFACTS, id: workspaceId, name: processId ?? '' },
    })).files);
}

/** The record id of an artifacts-root file (its path is a document id). */
export function artifactIdOf(file: Pick<File, 'path'>): string {
    return parseDocumentId(file.path)?.artifactId ?? file.path;
}

/** A discovered Copilot canvas extension, for the panel's "+" menu. */
export interface CopilotExtensionSummary { extensionKey: string; name: string; description?: string }

/** An opened extension canvas: its record id in the workspace, and where the extension serves it. */
export interface OpenedCopilotExtension { canvasId: string; instanceId: string; title: string; url?: string; embed: string; extensionKey: string }

/**
 * Copilot extension canvases: discovery (ExtensionService), opening one in a
 * chat (FileService.RunCanvas open_extension) and extension slash commands
 * (ChatService.RunCommand).
 */
export function extensionCanvasesApi(client: CocClient) {
    const target = targetOf(client);
    return {
        /** Empty while canvas extensions are off; never starts an extension. */
        listCopilotExtensions: (ws: string) => call<CopilotExtensionSummary[]>(async () => {
            const { extensions } = await createRpcClient(ExtensionService, target)
                .listExtensions({ kinds: [ExtensionKind.CANVAS_EXTENSION], repoId: ws });
            return extensions.map(e => ({
                extensionKey: e.id.replace(/^canvas-extension:/, ''), name: e.name, ...(e.description ? { description: e.description } : {}),
            }));
        }),
        /** Opens the extension's first canvas in the chat, reusing the chat's saved instance. */
        openCopilotExtensionByKey: (_ws: string, request: { processId: string; extensionKey: string }) =>
            call<OpenedCopilotExtension>(async () => {
                const opened = await createRpcClient(FileService, target).runCanvas({
                    root: { kind: RootKind.ARTIFACTS, name: request.processId },
                    op: { case: 'openExtension', value: { extensionKey: request.extensionKey } },
                });
                return {
                    canvasId: parseDocumentId(opened.file?.path ?? '')?.artifactId ?? '', instanceId: opened.instanceId,
                    title: opened.file?.name ?? '', ...(opened.url ? { url: opened.url } : {}),
                    embed: opened.embed, extensionKey: opened.extensionKey,
                };
            }),
        /** `handled` is false when no extension of the chat registers the command. */
        runCopilotExtensionCommand: (_ws: string | undefined, request: { processId: string; name: string; args?: string }) =>
            call<{ handled: boolean }>(async () => {
                const { handled } = await createRpcClient(ChatService, target)
                    .runCommand({ chatId: request.processId, name: request.name, args: request.args ?? '' });
                return { handled };
            }),
    };
}
