import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    DocumentKind, DocumentSchema, DocumentService, encodeDocumentId, parseDocumentId, snippetAround,
    type Document, type DocumentRef, type DocumentSearchResult,
} from '@plusplusoneplusplus/coc-api';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { artifactKindOf } from '../artifacts/artifact-types';
import type { CanvasMutationService } from '../canvas/canvas-mutation-service';
import { isArtifactCanvasType, isValidCanvasId, type CanvasDescriptor, type CanvasRecord } from '../canvas/canvas-store';
import { GLOBAL_WORKSPACE_ID } from '../workspaces/global-workspace';
import { isRepoGroupWorkspaceId } from '../workspaces/repo-group-workspace';
import type { NotesFileOps } from '../notes/notes-file-ops';
import type { TreeNode as NoteTreeNode } from '../notes/notes-tree';
import { notesCall } from './file-service';
import { CanvasExtensionOpError, type CanvasExtensionOps, type OpenedCanvasExtension } from '../canvas-extensions/canvas-extension-ops';

export interface DocumentServiceDeps {
    store: ProcessStore;
    /** Artifact and canvas records: reads from its store, writes through it (live updates, Kusto gate). */
    canvases: CanvasMutationService;
    notes: NotesFileOps;
    /** Copilot extension canvases (OpenDocument); OpenDocument is NotFound without it. */
    canvasExtensions?: CanvasExtensionOps;
}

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

const noteTitle = (notePath: string) => notePath.replace(/^.*\//, '').replace(/\.md$/i, '');

function flattenPages(nodes: NoteTreeNode[]): NoteTreeNode[] {
    return nodes.flatMap(n => n.type === 'page' ? [n] : flattenPages(n.children ?? []));
}

/** A record's document format: the artifact kind ("svg" for SVG code), else the canvas type. */
const formatOf = (d: Pick<CanvasDescriptor, 'type' | 'language'>) => artifactKindOf(d) ?? d.type;

/**
 * DocumentService over artifact and canvas records and notes. A project's
 * documents are its group workspace's; a repo's are that workspace's; a
 * chat's are the records it wrote. Record writes go through the canvas
 * mutation service (revision checks, live updates, the Kusto gate); note
 * writes through the notes file ops (mtime checks).
 */
export function registerDocumentService(router: ConnectRouter, deps: DocumentServiceDeps): void {
    const records = () => deps.canvases.records;

    /** The workspace (and chat filter) a request names. A chat alone means the chat's own workspace. */
    async function scopeOf(req: { projectId: string; repoId: string; chatId: string }): Promise<{ workspaceId: string; chatId: string }> {
        const named = req.projectId || req.repoId;
        if (req.chatId && !named) {
            const process = await deps.store.getProcess(req.chatId);
            const workspaceId = (process?.metadata as { workspaceId?: string } | undefined)?.workspaceId;
            if (!workspaceId) {throw new ConnectError(`chat ${req.chatId} not found`, Code.NotFound);}
            return { workspaceId, chatId: req.chatId };
        }
        return { workspaceId: named || GLOBAL_WORKSPACE_ID, chatId: req.chatId };
    }

    const owner = (workspaceId: string) => ({
        projectId: isRepoGroupWorkspaceId(workspaceId) ? workspaceId : '',
        repoId: !isRepoGroupWorkspaceId(workspaceId) && workspaceId !== GLOBAL_WORKSPACE_ID ? workspaceId : '',
    });

    const fromRecord = (r: CanvasDescriptor): Document => {
        const format = formatOf(r);
        return create(DocumentSchema, {
            id: encodeDocumentId({ kind: 'artifact', workspaceId: r.workspaceId, artifactId: r.id }),
            kind: isArtifactCanvasType(r.type) ? DocumentKind.ARTIFACT : DocumentKind.CANVAS,
            title: r.title, format, language: r.language ?? '', mimeType: r.mimeType ?? '',
            ...owner(r.workspaceId), chatId: r.processId ?? '', revision: String(r.revision),
            updatedAt: time(r.updatedAt), createdAt: time(r.createdAt), lastEditor: r.lastEditor ?? '',
            editable: EDITABLE_FORMATS.has(format),
        });
    };

    const fromNote = (workspaceId: string, notePath: string, mtime: number | undefined, modified?: string): Document => create(DocumentSchema, {
        id: encodeDocumentId({ kind: 'note', workspaceId, path: notePath }),
        kind: DocumentKind.NOTE, title: noteTitle(notePath), format: 'markdown', path: notePath, ...owner(workspaceId),
        revision: mtime !== undefined ? String(mtime) : '',
        updatedAt: mtime !== undefined ? timestampFromDate(new Date(mtime)) : time(modified),
        editable: true,
    });

    async function readNote(workspaceId: string, notePath: string): Promise<{ document: Document; content: string }> {
        const note = await notesCall(() => deps.notes.read(workspaceId, notePath));
        return { document: fromNote(workspaceId, notePath, note.mtime), content: note.content };
    }

    function recordOf(id: string): { ref: Extract<DocumentRef, { kind: 'artifact' }>; record: CanvasRecord } {
        const ref = decodeDocumentId(id);
        if (ref.kind !== 'artifact') {throw new ConnectError('notes have no saved versions or runs', Code.InvalidArgument);}
        if (!isValidCanvasId(ref.artifactId)) {throw new ConnectError('Invalid canvas ID', Code.InvalidArgument);}
        const record = records().getCanvas(ref.workspaceId, ref.artifactId);
        if (!record) {throw new ConnectError(`document ${id} not found`, Code.NotFound);}
        return { ref, record };
    }

    /** Records in a scope: artifacts and/or canvases. */
    const listRecords = (workspaceId: string, chatId: string, kinds: { artifacts: boolean; canvases: boolean }) =>
        records().listCanvases(workspaceId, chatId ? { processId: chatId } : undefined)
            .filter(r => isArtifactCanvasType(r.type) ? kinds.artifacts : kinds.canvases)
            .map(fromRecord);

    const impl: ServiceImpl<typeof DocumentService> = {
        async listDocuments(req) {
            if (req.versionsOf) {
                const { ref, record } = recordOf(req.versionsOf);
                const head = fromRecord(record);
                return {
                    documents: records().listVersions(ref.workspaceId, ref.artifactId)
                        .sort((a, b) => b.revision - a.revision)
                        .map(v => create(DocumentSchema, {
                            ...head, title: v.title, revision: String(v.revision), lastEditor: v.editor, updatedAt: time(v.updatedAt),
                        })),
                };
            }
            const scope = await scopeOf(req);
            const documents = listRecords(scope.workspaceId, scope.chatId, {
                artifacts: req.kind === DocumentKind.UNSPECIFIED || req.kind === DocumentKind.ARTIFACT,
                canvases: req.kind === DocumentKind.CANVAS,
            });
            if ((req.kind === DocumentKind.UNSPECIFIED || req.kind === DocumentKind.NOTE) && !scope.chatId) {
                const tree = await deps.notes.tree(scope.workspaceId).catch(() => ({ tree: [] as NoteTreeNode[] }));
                documents.push(...flattenPages(tree.tree).map(n => fromNote(scope.workspaceId, n.path, undefined, n.lastModifiedAt)));
            }
            const seconds = (d: Document) => Number(d.updatedAt?.seconds ?? 0n);
            // Stable sort: records keep the store's newest-first order on ties.
            return { documents: documents.sort((a, b) => seconds(b) - seconds(a)) };
        },

        async getDocument(req) {
            const ref = decodeDocumentId(req.id);
            if (ref.kind === 'note') {
                if (req.revision) {throw new ConnectError('notes have no saved versions', Code.InvalidArgument);}
                return readNote(ref.workspaceId, ref.path);
            }
            const { record } = recordOf(req.id);
            if (!req.revision) {return { document: fromRecord(record), content: record.content };}
            const version = /^\d+$/.test(req.revision) ? records().getVersion(ref.workspaceId, ref.artifactId, Number(req.revision)) : null;
            if (!version) {throw new ConnectError(`version ${req.revision} not found`, Code.NotFound);}
            return {
                document: create(DocumentSchema, { ...fromRecord(record), title: version.title, revision: String(version.revision), lastEditor: version.editor, updatedAt: time(version.updatedAt) }),
                content: version.content,
            };
        },

        async updateDocument(req) {
            const paths = req.updateMask?.paths.length ? req.updateMask.paths : ['content'];
            const unknown = paths.find(p => p !== 'content' && p !== 'title');
            if (unknown) {throw new ConnectError(`can't update ${unknown}`, Code.InvalidArgument);}
            const ref = decodeDocumentId(req.id);
            if (ref.kind === 'note') {
                if (paths.includes('title')) {throw new ConnectError('rename a note with FileService', Code.InvalidArgument);}
                const expectedMtime = req.baseRevision ? Number(req.baseRevision) : undefined;
                const written = await notesCall(() => deps.notes.write(ref.workspaceId, ref.path, req.content, Number.isFinite(expectedMtime) ? expectedMtime : undefined));
                return { document: fromNote(ref.workspaceId, ref.path, written.mtime) };
            }
            recordOf(req.id);
            const expectedRevision = req.baseRevision ? Number(req.baseRevision) : undefined;
            const outcome = deps.canvases.saveCanvas(ref.workspaceId, ref.artifactId, {
                ...(paths.includes('content') ? { content: req.content } : {}),
                ...(paths.includes('title') ? { title: req.title } : {}),
                ...(Number.isFinite(expectedRevision) ? { expectedRevision } : {}),
            });
            if (outcome.kind === 'not-found') {throw new ConnectError(`document ${req.id} not found`, Code.NotFound);}
            if (outcome.kind === 'revision-conflict') {throw new ConnectError(`document changed: now at revision ${outcome.currentRevision ?? ''}`, Code.Aborted);}
            if (outcome.kind === 'invalid') {
                throw new ConnectError(outcome.error, /read-only/i.test(outcome.error) ? Code.FailedPrecondition : Code.InvalidArgument);
            }
            return { document: fromRecord(outcome.canvas) };
        },

        async createDocument(req) {
            const scope = await scopeOf(req);
            if (req.kind === DocumentKind.NOTE) {
                if (scope.chatId) {throw new ConnectError('notes belong to a project or repo, not a chat', Code.InvalidArgument);}
                const notePath = req.path.trim().replace(/^\/+/, '');
                if (!/\.md$/i.test(notePath)) {throw new ConnectError('a note needs a path ending in .md', Code.InvalidArgument);}
                await notesCall(() => deps.notes.create(scope.workspaceId, notePath, 'page'));
                if (req.content) {
                    await notesCall(() => deps.notes.write(scope.workspaceId, notePath, req.content));
                }
                return { document: (await readNote(scope.workspaceId, notePath)).document };
            }
            const chat = scope.chatId ? { processId: scope.chatId } : {};
            if (req.kind === DocumentKind.CANVAS) {
                if (req.format !== 'kusto') {throw new ConnectError('only Kusto canvases can be created', Code.InvalidArgument);}
                if (!deps.canvases.kustoEnabled()) {throw new ConnectError('Kusto is turned off', Code.FailedPrecondition);}
                return { document: fromRecord(deps.canvases.createKustoCanvas(scope.workspaceId, { title: req.title.trim() || 'Kusto Query', content: req.content, ...chat })) };
            }
            return {
                document: fromRecord(deps.canvases.createMarkdownArtifact(scope.workspaceId, {
                    title: req.title.trim() || 'Untitled artifact', content: req.content, ...chat,
                })),
            };
        },

        async searchDocuments(req) {
            const query = req.query.trim();
            if (!query) {throw new ConnectError('query is required', Code.InvalidArgument);}
            const limit = Math.min(req.limit > 0 ? req.limit : 50, 200);
            const scope = await scopeOf(req);
            const result = (document: Document, line: number, text: string): DocumentSearchResult[] => {
                const hit = snippetAround(text, query, 10_000);
                return hit ? [{ $typeName: 'coc.v1.DocumentSearchResult', document, line, snippet: hit.snippet, highlights: hit.highlights.map(h => ({ $typeName: 'coc.v1.TextRange', ...h })) }] : [];
            };
            const byName = listRecords(scope.workspaceId, scope.chatId, { artifacts: true, canvases: false }).flatMap(d => result(d, 0, d.title));
            const byText: DocumentSearchResult[] = [];
            let truncated = false;
            if (!scope.chatId) {
                const notes = await deps.notes.search(scope.workspaceId, query).catch(() => ({ results: [], truncated: false }));
                truncated = notes.truncated;
                for (const r of notes.results) {
                    const document = fromNote(scope.workspaceId, r.path, undefined);
                    for (const m of r.matches) {
                        (m.line === 0 ? byName : byText).push(...result(document, m.line, m.line === 0 ? document.title : m.text));
                    }
                }
            }
            const all = [...byName, ...byText];
            return { results: all.slice(0, limit), truncated: truncated || all.length > limit };
        },

        async deleteDocument(req) {
            const ref = decodeDocumentId(req.id);
            if (ref.kind !== 'note') {throw new ConnectError('only notes can be deleted', Code.FailedPrecondition);}
            await notesCall(() => deps.notes.remove(ref.workspaceId, ref.path));
            return {};
        },

        async runDocument(req, context) {
            const { ref, record } = recordOf(req.id);
            if (record.type !== 'kusto') {throw new ConnectError('only Kusto canvases run', Code.InvalidArgument);}
            if (!deps.canvases.kustoEnabled()) {throw new ConnectError('Kusto is turned off', Code.FailedPrecondition);}
            const overrides = {
                ...(req.query !== undefined ? { query: req.query } : {}),
                ...(req.clusterUrl !== undefined ? { clusterUrl: req.clusterUrl } : {}),
                ...(req.database !== undefined ? { database: req.database } : {}),
            };
            const outcome = await deps.canvases.runKusto(ref.workspaceId, ref.artifactId, overrides, context.signal);
            if (outcome.kind === 'not-found') {throw new ConnectError(`document ${req.id} not found`, Code.NotFound);}
            if (outcome.kind === 'wrong-type') {throw new ConnectError('only Kusto canvases run', Code.InvalidArgument);}
            if (outcome.kind === 'revision-conflict') {throw new ConnectError(`document changed: now at revision ${outcome.currentRevision}`, Code.Aborted);}
            if (outcome.kind === 'persist-failed') {throw new ConnectError(`Failed to persist run: ${outcome.error}`, Code.Internal);}
            return { document: fromRecord(outcome.canvas), content: outcome.canvas.content };
        },

        async openDocument(req, context) {
            const ops = deps.canvasExtensions;
            const toResponse = (opened: OpenedCanvasExtension) => ({
                document: fromRecord(opened.canvas), url: opened.url ?? '', embed: opened.embed,
                instanceId: opened.instanceId, extensionKey: opened.extensionKey,
            });
            try {
                if (req.id) {
                    const ref = decodeDocumentId(req.id);
                    if (ref.kind !== 'artifact') {throw new ConnectError(`document ${req.id} is not an extension canvas`, Code.NotFound);}
                    if (!isValidCanvasId(ref.artifactId)) {throw new ConnectError('Invalid canvas ID', Code.InvalidArgument);}
                    if (!ops) {throw new ConnectError('Canvas extensions are turned off', Code.NotFound);}
                    return toResponse(await ops.reopen(ref.workspaceId, ref.artifactId, { reload: req.reload, signal: context.signal }));
                }
                if (!req.chatId || !req.extensionKey) {throw new ConnectError('id, or chat_id and extension_key, required', Code.InvalidArgument);}
                if (!ops) {throw new ConnectError('Canvas extensions are turned off', Code.NotFound);}
                const { workspaceId } = await scopeOf({ projectId: '', repoId: '', chatId: req.chatId });
                return toResponse(await ops.openByKey(workspaceId, req.chatId, req.extensionKey));
            } catch (error) {
                if (error instanceof CanvasExtensionOpError) {
                    throw new ConnectError(error.message, error.kind === 'failed' ? Code.FailedPrecondition : Code.NotFound);
                }
                throw error;
            }
        },
    };
    router.service(DocumentService, impl);
}
