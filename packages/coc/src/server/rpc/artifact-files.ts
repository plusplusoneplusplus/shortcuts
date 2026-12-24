/**
 * FileService's artifacts root (ROOT_KIND_ARTIFACTS): the artifact and canvas
 * records a project, repo or chat keeps, as Files whose path is a document
 * id. Record writes go through the canvas mutation service (revision checks,
 * live updates, the Kusto gate); RunCanvas runs Kusto canvases and opens
 * Copilot extension canvases.
 */
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type HandlerContext, type ServiceImpl } from '@connectrpc/connect';
import {
    createCocClient, DocumentInfoSchema, DocumentKind, FileSchema, FileService, RootKind, encodeDocumentId, parseDocumentId,
    type DocumentRef, type File, type Root, type RunCanvasResponseSchema,
} from '@plusplusoneplusplus/coc-api';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { artifactKindOf } from '../artifacts/artifact-types';
import type { CanvasMutationService } from '../canvas/canvas-mutation-service';
import { isArtifactCanvasType, isValidCanvasId, type CanvasDescriptor, type CanvasRecord } from '../canvas/canvas-store';
import { GLOBAL_WORKSPACE_ID } from '@plusplusoneplusplus/coc-native';
import { isRepoGroupWorkspaceId } from '../workspaces/repo-group-workspace';
import { CanvasExtensionOpError, type CanvasExtensionOps, type OpenedCanvasExtension } from '../canvas-extensions/canvas-extension-ops';
import type { PeerChannel } from '../peers/peer-channel';
import { peerTransport } from '../peers/peer-rpc';

export interface ArtifactFilesDeps {
    store: ProcessStore;
    /** Artifact and canvas records: reads from its store, writes through it (live updates, Kusto gate). */
    canvases: CanvasMutationService;
    /** Copilot extension canvases (RunCanvas open_extension); NotFound without it. */
    canvasExtensions?: CanvasExtensionOps;
    /**
     * Sandbox threads on other servers, by chat id: where a bare record id
     * from such a chat is read (that server's FileService, over the event channel).
     */
    remoteChats?: { remoteChatHost(chatId: string): RemoteChatHost | undefined };
    /** The event channel the reads from other servers go over. */
    peers?: Pick<PeerChannel, 'request'>;
}

/** A chat's host server, by identity, and the chat id there. */
export interface RemoteChatHost { peer: string; label: string; chatId: string }

type Impl = ServiceImpl<typeof FileService>;
type Req<K extends keyof Impl> = Parameters<NonNullable<Impl[K]>>[0];

const REMOTE_TIMEOUT_MS = 10_000;

/** Formats a phone can edit as text. */
const EDITABLE_FORMATS = new Set(['markdown', 'code', 'svg', 'html']);

export { encodeDocumentId };

export function decodeDocumentId(id: string): DocumentRef {
    const ref = parseDocumentId(id);
    if (!ref) {throw new ConnectError(`document ${id} not found`, Code.NotFound);}
    return ref;
}

const time = (iso: string | undefined) => {
    const date = iso ? new Date(iso) : undefined;
    return date && !Number.isNaN(date.getTime()) ? timestampFromDate(date) : undefined;
};

/** A record's document format: the artifact kind ("svg" for SVG code), else the canvas type. */
const formatOf = (d: Pick<CanvasDescriptor, 'type' | 'language'>) => artifactKindOf(d) ?? d.type;

/**
 * The artifacts root's FileService calls. A project's records are its group
 * workspace's; a repo's are that workspace's; a chat's are the records it
 * wrote.
 */
export function createArtifactFiles(deps: ArtifactFilesDeps) {
    const records = () => deps.canvases.records;

    /** The workspace (and chat filter) a root names. A chat alone means the chat's own workspace. */
    async function scopeOf(root: Root | undefined): Promise<{ workspaceId: string; chatId: string }> {
        const named = root?.id ?? '';
        const chatId = root?.name ?? '';
        if (chatId && !named) {
            const workspaceId = await chatWorkspace(chatId);
            if (!workspaceId) {throw new ConnectError(`chat ${chatId} not found`, Code.NotFound);}
            return { workspaceId, chatId };
        }
        return { workspaceId: named || GLOBAL_WORKSPACE_ID, chatId };
    }

    const owner = (workspaceId: string) => ({
        projectId: isRepoGroupWorkspaceId(workspaceId) ? workspaceId : '',
        repoId: !isRepoGroupWorkspaceId(workspaceId) && workspaceId !== GLOBAL_WORKSPACE_ID ? workspaceId : '',
    });

    const fromRecord = (r: CanvasDescriptor): File => {
        const format = formatOf(r);
        return create(FileSchema, {
            path: encodeDocumentId({ kind: 'artifact', workspaceId: r.workspaceId, artifactId: r.id }),
            name: r.title, revision: String(r.revision), updatedAt: time(r.updatedAt),
            document: {
                kind: isArtifactCanvasType(r.type) ? DocumentKind.ARTIFACT : DocumentKind.CANVAS,
                format, language: r.language ?? '', mimeType: r.mimeType ?? '',
                ...owner(r.workspaceId), chatId: r.processId ?? '', createdAt: time(r.createdAt), lastEditor: r.lastEditor ?? '',
                editable: EDITABLE_FORMATS.has(format),
            },
        });
    };

    /** A chat's workspace on this server, if the chat is here. */
    async function chatWorkspace(chatId: string): Promise<string | undefined> {
        const process = await deps.store.getProcess(chatId);
        return (process?.metadata as { workspaceId?: string } | undefined)?.workspaceId;
    }

    /**
     * Where a bare record id (from an `artifact://<id>` link) lives: the
     * chat's workspace, else a remote sandbox's server (`remote`), else any
     * workspace here (the chat's own record first). Undefined when none has it.
     */
    async function locateRecord(recordId: string, chatId: string): Promise<
        { ref: DocumentRef } | { remote: RemoteChatHost } | undefined
    > {
        if (!isValidCanvasId(recordId)) {return undefined;}
        const ref = (workspaceId: string) => ({ ref: { kind: 'artifact' as const, workspaceId, artifactId: recordId } });
        if (chatId) {
            const workspaceId = await chatWorkspace(chatId);
            if (workspaceId && records().getCanvas(workspaceId, recordId)) {return ref(workspaceId);}
            const remote = deps.remoteChats?.remoteChatHost(chatId);
            if (remote) {return { remote };}
        }
        const found = records().findWorkspaceIds(recordId)
            .map(workspaceId => records().getCanvas(workspaceId, recordId))
            .filter((r): r is CanvasRecord => !!r);
        const best = found.find(r => chatId && r.processId === chatId) ?? found.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
        return best ? ref(best.workspaceId) : undefined;
    }

    /** A document id, or a bare record id resolved to one (or to a remote server). */
    async function resolveId(id: string, chatId: string): Promise<{ id: string } | { remote: RemoteChatHost }> {
        if (parseDocumentId(id)) {return { id };}
        const found = await locateRecord(id, chatId);
        if (!found) {throw new ConnectError(`document ${id} not found`, Code.NotFound);}
        return 'remote' in found ? found : { id: encodeDocumentId(found.ref) };
    }

    const remoteFiles = (host: RemoteChatHost) => {
        if (!deps.peers) {throw new ConnectError(`${host.label} cannot be reached: this server has no event channel`, Code.Unavailable);}
        return createCocClient(FileService, peerTransport(deps.peers, host.peer, REMOTE_TIMEOUT_MS, host.label));
    };
    const remoteRoot = (chatId: string) => ({ kind: RootKind.ARTIFACTS, id: '', name: chatId });

    function recordOf(id: string): { ref: DocumentRef; record: CanvasRecord } {
        const ref = decodeDocumentId(id);
        if (!isValidCanvasId(ref.artifactId)) {throw new ConnectError('Invalid canvas ID', Code.InvalidArgument);}
        const record = records().getCanvas(ref.workspaceId, ref.artifactId);
        if (!record) {throw new ConnectError(`document ${id} not found`, Code.NotFound);}
        return { ref, record };
    }

    const required = (value: string, name: string) => {
        if (!value) {throw new ConnectError(`${name} is required`, Code.InvalidArgument);}
        return value;
    };

    async function listFiles(req: Req<'listFiles'>) {
        if (req.versions) {
            const resolved = await resolveId(required(req.path, 'path'), req.root?.name ?? '');
            if ('remote' in resolved) {
                return remoteFiles(resolved.remote).listFiles(
                    { root: remoteRoot(resolved.remote.chatId), path: req.path, versions: true }, { timeoutMs: REMOTE_TIMEOUT_MS });
            }
            const { ref, record } = recordOf(resolved.id);
            const head = fromRecord(record);
            return {
                files: records().listVersions(ref.workspaceId, ref.artifactId)
                    .sort((a, b) => b.revision - a.revision)
                    .map(v => create(FileSchema, {
                        ...head, name: v.title, revision: String(v.revision), updatedAt: time(v.updatedAt),
                        document: create(DocumentInfoSchema, { ...head.document!, lastEditor: v.editor }),
                    })),
            };
        }
        const scope = await scopeOf(req.root);
        const files = records().listCanvases(scope.workspaceId, scope.chatId ? { processId: scope.chatId } : undefined)
            .filter(r => isArtifactCanvasType(r.type) !== req.canvases)
            .map(fromRecord);
        const seconds = (f: File) => Number(f.updatedAt?.seconds ?? 0n);
        // Stable sort: records keep the store's newest-first order on ties.
        return { files: files.sort((a, b) => seconds(b) - seconds(a)) };
    }

    async function getFile(req: Req<'getFile'>) {
        const resolved = await resolveId(required(req.path, 'path'), req.root?.name ?? '');
        if ('remote' in resolved) {
            return remoteFiles(resolved.remote).getFile(
                { root: remoteRoot(resolved.remote.chatId), path: req.path, revision: req.revision }, { timeoutMs: REMOTE_TIMEOUT_MS });
        }
        const { ref, record } = recordOf(resolved.id);
        if (!req.revision) {return { file: fromRecord(record), content: record.content };}
        const version = /^\d+$/.test(req.revision) ? records().getVersion(ref.workspaceId, ref.artifactId, Number(req.revision)) : null;
        if (!version) {throw new ConnectError(`version ${req.revision} not found`, Code.NotFound);}
        const head = fromRecord(record);
        return {
            file: create(FileSchema, {
                ...head, name: version.title, revision: String(version.revision), updatedAt: time(version.updatedAt),
                document: create(DocumentInfoSchema, { ...head.document!, lastEditor: version.editor }),
            }),
            content: version.content,
        };
    }

    async function updateFile(req: Req<'updateFile'>) {
        const paths = req.updateMask?.paths ?? [];
        if (paths.length === 0) {throw new ConnectError('update_mask is required', Code.InvalidArgument);}
        const unknown = paths.find(p => p !== 'content' && p !== 'name');
        if (unknown) {throw new ConnectError(`can't update ${unknown}`, Code.InvalidArgument);}
        const { ref } = recordOf(required(req.path, 'path'));
        const expectedRevision = req.baseRevision ? Number(req.baseRevision) : undefined;
        const outcome = deps.canvases.saveCanvas(ref.workspaceId, ref.artifactId, {
            ...(paths.includes('content') ? { content: req.content } : {}),
            ...(paths.includes('name') ? { title: req.file?.name ?? '' } : {}),
            ...(Number.isFinite(expectedRevision) ? { expectedRevision } : {}),
        });
        if (outcome.kind === 'not-found') {throw new ConnectError(`document ${req.path} not found`, Code.NotFound);}
        if (outcome.kind === 'revision-conflict') {throw new ConnectError(`document changed: now at revision ${outcome.currentRevision ?? ''}`, Code.Aborted);}
        if (outcome.kind === 'invalid') {
            throw new ConnectError(outcome.error, /read-only/i.test(outcome.error) ? Code.FailedPrecondition : Code.InvalidArgument);
        }
        return { file: fromRecord(outcome.canvas) };
    }

    async function createFile(req: Req<'createFile'>) {
        const scope = await scopeOf(req.root);
        const chat = scope.chatId ? { processId: scope.chatId } : {};
        if (req.format === 'kusto') {
            if (!deps.canvases.kustoEnabled()) {throw new ConnectError('Kusto is turned off', Code.FailedPrecondition);}
            return { file: fromRecord(deps.canvases.createKustoCanvas(scope.workspaceId, { title: req.name.trim() || 'Kusto Query', content: req.content, ...chat })) };
        }
        if (req.format && req.format !== 'markdown') {throw new ConnectError('only Markdown artifacts and Kusto canvases can be created', Code.InvalidArgument);}
        return {
            file: fromRecord(deps.canvases.createMarkdownArtifact(scope.workspaceId, {
                title: req.name.trim() || 'Untitled artifact', content: req.content, ...chat,
            })),
        };
    }

    async function runCanvas(req: Req<'runCanvas'>, context: HandlerContext): Promise<MessageInitShape<typeof RunCanvasResponseSchema>> {
        const op = req.op;
        if (op.case === 'kusto') {
            const { ref, record } = recordOf(required(req.path, 'path'));
            if (record.type !== 'kusto') {throw new ConnectError('only Kusto canvases run', Code.InvalidArgument);}
            if (!deps.canvases.kustoEnabled()) {throw new ConnectError('Kusto is turned off', Code.FailedPrecondition);}
            const o = op.value;
            const overrides = {
                ...(o.query !== undefined ? { query: o.query } : {}),
                ...(o.clusterUrl !== undefined ? { clusterUrl: o.clusterUrl } : {}),
                ...(o.database !== undefined ? { database: o.database } : {}),
            };
            const outcome = await deps.canvases.runKusto(ref.workspaceId, ref.artifactId, overrides, context.signal);
            if (outcome.kind === 'not-found') {throw new ConnectError(`document ${req.path} not found`, Code.NotFound);}
            if (outcome.kind === 'wrong-type') {throw new ConnectError('only Kusto canvases run', Code.InvalidArgument);}
            if (outcome.kind === 'revision-conflict') {throw new ConnectError(`document changed: now at revision ${outcome.currentRevision}`, Code.Aborted);}
            if (outcome.kind === 'persist-failed') {throw new ConnectError(`Failed to persist run: ${outcome.error}`, Code.Internal);}
            return { file: fromRecord(outcome.canvas), content: outcome.canvas.content };
        }
        if (op.case !== 'openExtension') {throw new ConnectError('op is required', Code.InvalidArgument);}
        const ops = deps.canvasExtensions;
        const toResponse = (opened: OpenedCanvasExtension) => ({
            file: fromRecord(opened.canvas), url: opened.url ?? '', embed: opened.embed,
            instanceId: opened.instanceId, extensionKey: opened.extensionKey,
        });
        try {
            if (req.path) {
                const ref = decodeDocumentId(req.path);
                if (!isValidCanvasId(ref.artifactId)) {throw new ConnectError('Invalid canvas ID', Code.InvalidArgument);}
                if (!ops) {throw new ConnectError('Canvas extensions are turned off', Code.NotFound);}
                return toResponse(await ops.reopen(ref.workspaceId, ref.artifactId, { reload: op.value.reload, signal: context.signal }));
            }
            const chatId = req.root?.name ?? '';
            if (!chatId || !op.value.extensionKey) {throw new ConnectError('path, or root.name (a chat) and extension_key, required', Code.InvalidArgument);}
            if (!ops) {throw new ConnectError('Canvas extensions are turned off', Code.NotFound);}
            const { workspaceId } = await scopeOf({ kind: RootKind.ARTIFACTS, id: '', name: chatId } as Root);
            return toResponse(await ops.openByKey(workspaceId, chatId, op.value.extensionKey));
        } catch (error) {
            if (error instanceof CanvasExtensionOpError) {
                throw new ConnectError(error.message, error.kind === 'failed' ? Code.FailedPrecondition : Code.NotFound);
            }
            throw error;
        }
    }

    const unsupported = (what: string) => async (): Promise<never> => {
        throw new ConnectError(`${what} is not supported in an artifacts root`, Code.InvalidArgument);
    };

    return { listFiles, getFile, createFile, updateFile, runCanvas, deleteFile: unsupported('DeleteFile'), searchFiles: unsupported('SearchFiles') };
}

export type ArtifactFiles = ReturnType<typeof createArtifactFiles>;
