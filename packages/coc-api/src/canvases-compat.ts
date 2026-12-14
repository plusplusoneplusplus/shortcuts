/**
 * The REST canvas and artifact clients' calls (`client.canvases.*`,
 * `client.artifacts.*` in coc-client) over DocumentService, keeping the REST
 * answers: records addressed by (workspace, record id), numeric revisions,
 * ISO times, `type` for canvases and `kind` for artifacts. Lets the dashboard
 * move onto the RPC without changing its canvas shapes. Browser-safe.
 */
import { Code, ConnectError, type Client } from '@connectrpc/connect';
import { timestampDate, type Timestamp } from '@bufbuild/protobuf/wkt';
import { DocumentKind, type Document, type DocumentService } from './gen/coc/v1/document_pb';
import { parseDocumentId, recordDocumentId } from './document-ids';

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

/** The REST record summary of a DocumentService artifact or canvas. */
export function canvasRecordOf(d: Document): CanvasRecordSummary {
    const ref = parseDocumentId(d.id);
    const recordId = ref?.kind === 'artifact' ? ref.artifactId : d.id;
    const workspaceId = ref?.workspaceId ?? '';
    const svg = d.format === 'svg';
    return {
        id: recordId, workspaceId, title: d.title, type: svg ? 'code' : d.format,
        ...(d.language || svg ? { language: d.language || 'svg' } : {}),
        ...(d.mimeType ? { mimeType: d.mimeType } : {}),
        revision: Number(d.revision) || 0, createdAt: iso(d.createdAt || d.updatedAt), updatedAt: iso(d.updatedAt),
        ...(d.chatId ? { processId: d.chatId } : {}),
        lastEditor: editorOf(d.lastEditor),
    };
}

export function artifactRecordOf(d: Document): ArtifactRecordSummary {
    const { type: _type, ...rest } = canvasRecordOf(d);
    return { ...rest, kind: d.format };
}

async function call<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof ConnectError && error.code === Code.Aborted) {throw new RecordConflict(error.rawMessage);}
        throw error;
    }
}

export function createCanvasesFacade(rpc: Client<typeof DocumentService>) {
    const id = recordDocumentId;
    /** Records of one workspace, optionally one chat's. repo_id names any workspace (repo, project group or global). */
    const scope = (workspaceId: string, processId?: string) => ({ repoId: workspaceId, chatId: processId ?? '' });
    const full = (d: Document | undefined, content: string): CanvasRecordFull => ({ ...canvasRecordOf(d!), content });
    const get = async (workspaceId: string, recordId: string): Promise<CanvasRecordFull> => {
        const got = await rpc.getDocument({ id: id(workspaceId, recordId) });
        return full(got.document, got.content);
    };
    const listVersions = async (workspaceId: string, recordId: string): Promise<RecordVersionMeta[]> =>
        (await rpc.listDocuments({ versionsOf: id(workspaceId, recordId) })).documents.map(d => ({
            revision: Number(d.revision) || 0, title: d.title, editor: editorOf(d.lastEditor), updatedAt: iso(d.updatedAt),
        }));
    const getVersion = async (workspaceId: string, recordId: string, revision: number): Promise<RecordVersion> => {
        const got = await rpc.getDocument({ id: id(workspaceId, recordId), revision: String(revision) });
        const d = got.document!;
        return { revision: Number(d.revision) || revision, title: d.title, editor: editorOf(d.lastEditor), updatedAt: iso(d.updatedAt), content: got.content };
    };
    const save = (workspaceId: string, recordId: string, request: { content?: string; expectedRevision?: number; title?: string }) => call(async () => {
        const paths = [...(request.content !== undefined ? ['content'] : []), ...(request.title !== undefined ? ['title'] : [])];
        if (!paths.length) {throw new ConnectError('Provide content or title', Code.InvalidArgument);}
        const updated = await rpc.updateDocument({
            id: id(workspaceId, recordId), content: request.content ?? '', title: request.title ?? '', updateMask: { paths },
            baseRevision: request.expectedRevision !== undefined ? String(request.expectedRevision) : '',
        });
        // The update answers without content: a title-only save reads it back.
        return request.content !== undefined ? full(updated.document, request.content) : get(workspaceId, recordId);
    });

    const canvases = {
        /** Every record of the workspace (artifacts and canvases), newest first. */
        async list(workspaceId: string, query?: { processId?: string }): Promise<CanvasRecordSummary[]> {
            const [artifacts, live] = await Promise.all([DocumentKind.ARTIFACT, DocumentKind.CANVAS].map(kind =>
                rpc.listDocuments({ ...scope(workspaceId, query?.processId), kind })));
            const time = (r: CanvasRecordSummary) => Date.parse(r.updatedAt) || 0;
            return [...artifacts.documents, ...live.documents].map(canvasRecordOf).sort((a, b) => time(b) - time(a));
        },
        /** A new Markdown artifact (`type: 'markdown'`) or, with Kusto on, a Kusto canvas (`type: 'kusto'`). */
        async create(workspaceId: string, request: { type: string; title: string; content: string; processId?: string }): Promise<CanvasRecordFull> {
            const kusto = request.type === 'kusto';
            if (!kusto && request.type !== 'markdown') {throw new ConnectError('Only Markdown artifacts and Kusto canvases can be created here', Code.InvalidArgument);}
            const created = await rpc.createDocument({
                ...scope(workspaceId, request.processId), kind: kusto ? DocumentKind.CANVAS : DocumentKind.ARTIFACT,
                format: kusto ? 'kusto' : '', title: request.title, content: request.content,
            });
            return full(created.document, request.content);
        },
        get,
        save,
        /** Runs a Kusto canvas's query, optionally replacing the stored query, cluster or database first. */
        run: (workspaceId: string, recordId: string, overrides?: { query?: string; clusterUrl?: string; database?: string }) => call(async () => {
            const ran = await rpc.runDocument({ id: id(workspaceId, recordId), ...overrides });
            return full(ran.document, ran.content);
        }),
        listVersions,
        getVersion,
    };

    const artifacts = {
        async list(workspaceId: string, query?: { processId?: string }): Promise<ArtifactRecordSummary[]> {
            return (await rpc.listDocuments({ ...scope(workspaceId, query?.processId), kind: DocumentKind.ARTIFACT })).documents.map(artifactRecordOf);
        },
        /** Fails NotFound for a canvas record, like the old `/artifacts` routes. */
        async get(workspaceId: string, recordId: string): Promise<ArtifactRecordFull> {
            const got = await rpc.getDocument({ id: id(workspaceId, recordId) });
            if (got.document?.kind !== DocumentKind.ARTIFACT) {throw new ConnectError('Artifact not found', Code.NotFound);}
            return { ...artifactRecordOf(got.document!), content: got.content };
        },
        listVersions,
        getVersion,
    };

    return { canvases, artifacts };
}
