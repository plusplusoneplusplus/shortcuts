/**
 * Test-only copy of the dashboard's artifact/canvas records client
 * (coc-dashboard src/react/features/canvas/canvasRecords.ts), for server
 * suites written against the old canvas and artifact routes.
 *
 * The REST canvas and artifact clients' calls (`client.canvases.*`,
 * `client.artifacts.*` in coc-client) over FileService artifacts roots, keeping the REST
 * answers: records addressed by (workspace, record id), numeric revisions,
 * ISO times, `type` for canvases and `kind` for artifacts. Lets the dashboard
 * move onto the RPC without changing its canvas shapes. Browser-safe.
 */
import { Code, ConnectError, type Client } from '@connectrpc/connect';
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import { DocumentKind, RootKind, parseDocumentId, recordDocumentId, type File, type FileService } from '@plusplusoneplusplus/coc-api';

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

/** An artifact as `GET /artifacts` listed it: `kind` ("svg" for SVG code) instead of `type`. */
export type ArtifactRecordSummary = Omit<CanvasRecordSummary, 'type'> & { kind: string };
export type ArtifactRecordFull = ArtifactRecordSummary & { content: string };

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
export function canvasRecordOf(f: File): CanvasRecordSummary {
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

export function artifactRecordOf(f: File): ArtifactRecordSummary {
    const { type: _type, ...rest } = canvasRecordOf(f);
    return { ...rest, kind: f.document?.format ?? '' };
}

async function call<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof ConnectError && error.code === Code.Aborted) {throw new RecordConflict(error.rawMessage);}
        throw error;
    }
}

export function createCanvasesFacade(rpc: Client<typeof FileService>) {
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
    const save = (workspaceId: string, recordId: string, request: { content?: string; expectedRevision?: number; title?: string }) => call(async () => {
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
        run: (workspaceId: string, recordId: string, overrides?: { query?: string; clusterUrl?: string; database?: string }) => call(async () => {
            const ran = await rpc.runCanvas({ root: root(), path: id(workspaceId, recordId), op: { case: 'kusto', value: { ...overrides } } });
            return full(ran.file, ran.content);
        }),
        listVersions,
        getVersion,
    };

    const artifacts = {
        async list(workspaceId: string, query?: { processId?: string }): Promise<ArtifactRecordSummary[]> {
            return (await rpc.listFiles({ root: root(workspaceId, query?.processId) })).files.map(artifactRecordOf);
        },
        /** Fails NotFound for a canvas record, like the old `/artifacts` routes. */
        async get(workspaceId: string, recordId: string): Promise<ArtifactRecordFull> {
            const got = await rpc.getFile({ root: root(), path: id(workspaceId, recordId) });
            if (got.file?.document?.kind !== DocumentKind.ARTIFACT) {throw new ConnectError('Artifact not found', Code.NotFound);}
            return { ...artifactRecordOf(got.file!), content: got.content };
        },
        listVersions,
        getVersion,
    };

    return { canvases, artifacts };
}
