import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import { DocumentKind, DocumentSchema, DocumentService, snippetAround, type Document, type DocumentSearchResult } from '@plusplusoneplusplus/coc-api';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { GLOBAL_WORKSPACE_ID } from '../workspaces/global-workspace';
import { isRepoGroupWorkspaceId } from '../workspaces/repo-group-workspace';

export interface DocumentServiceDeps {
    store: ProcessStore;
    /** This server's own REST base URL; reads and writes go through its artifact and notes routes. */
    getLocalBaseUrl: () => string;
}

/** What an opaque document id points at. */
type DocumentRef =
    | { kind: 'artifact'; workspaceId: string; artifactId: string }
    | { kind: 'note'; workspaceId: string; path: string };

/** Formats a phone can edit as text. */
const EDITABLE_FORMATS = new Set(['markdown', 'code', 'svg', 'html']);

export function encodeDocumentId(ref: DocumentRef): string {
    const parts = ref.kind === 'artifact' ? ['a', ref.workspaceId, ref.artifactId] : ['n', ref.workspaceId, ref.path];
    return Buffer.from(JSON.stringify(parts)).toString('base64url');
}

export function decodeDocumentId(id: string): DocumentRef {
    try {
        const [k, workspaceId, rest] = JSON.parse(Buffer.from(id, 'base64url').toString()) as string[];
        if (typeof workspaceId === 'string' && typeof rest === 'string' && workspaceId && rest) {
            if (k === 'a') {return { kind: 'artifact', workspaceId, artifactId: rest };}
            if (k === 'n') {return { kind: 'note', workspaceId, path: rest };}
        }
    } catch { /* fall through */ }
    throw new ConnectError(`document ${id} not found`, Code.NotFound);
}

interface ArtifactJson {
    id: string;
    workspaceId: string;
    title: string;
    kind: string;
    language?: string;
    revision: number;
    updatedAt: string;
    processId?: string;
    content?: string;
}

interface NoteTreeNode {
    name: string;
    path: string;
    type: 'notebook' | 'section' | 'page';
    children?: NoteTreeNode[];
    lastModifiedAt?: string;
}

async function rest<T>(baseUrl: string, pathname: string, method = 'GET', body?: unknown): Promise<{ status: number; json: T }> {
    const res = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: unknown;
    try { json = text ? JSON.parse(text) : {}; } catch { json = { error: text }; }
    if (!res.ok && res.status !== 409) {
        const message = (json as { error?: string }).error || `HTTP ${res.status}`;
        const code = res.status === 404 ? Code.NotFound : res.status === 400 ? Code.InvalidArgument : Code.Internal;
        throw new ConnectError(message, code);
    }
    return { status: res.status, json: json as T };
}

const noteTitle = (notePath: string) => notePath.replace(/^.*\//, '').replace(/\.md$/i, '');

function flattenPages(nodes: NoteTreeNode[]): NoteTreeNode[] {
    return nodes.flatMap(n => n.type === 'page' ? [n] : flattenPages(n.children ?? []));
}

/**
 * DocumentService over artifacts and notes. A project's documents are its
 * group workspace's; a repo's are that workspace's; a chat's are the
 * artifacts it wrote. Writes keep the REST routes' revision checks
 * (artifact revision, note mtime) and their live updates.
 */
export function registerDocumentService(router: ConnectRouter, deps: DocumentServiceDeps): void {
    const base = () => deps.getLocalBaseUrl();
    const ws = (id: string) => encodeURIComponent(id);

    async function scopeOf(req: { projectId: string; repoId: string; chatId: string }): Promise<{ workspaceId: string; chatId: string }> {
        if (req.chatId) {
            const process = await deps.store.getProcess(req.chatId);
            const workspaceId = (process?.metadata as { workspaceId?: string } | undefined)?.workspaceId;
            if (!workspaceId) {throw new ConnectError(`chat ${req.chatId} not found`, Code.NotFound);}
            return { workspaceId, chatId: req.chatId };
        }
        return { workspaceId: req.projectId || req.repoId || GLOBAL_WORKSPACE_ID, chatId: '' };
    }

    const owner = (workspaceId: string) => ({
        projectId: isRepoGroupWorkspaceId(workspaceId) ? workspaceId : '',
        repoId: !isRepoGroupWorkspaceId(workspaceId) && workspaceId !== GLOBAL_WORKSPACE_ID ? workspaceId : '',
    });

    const fromArtifact = (a: ArtifactJson): Document => create(DocumentSchema, {
        id: encodeDocumentId({ kind: 'artifact', workspaceId: a.workspaceId, artifactId: a.id }),
        kind: DocumentKind.ARTIFACT, title: a.title, format: a.kind, language: a.language ?? '',
        ...owner(a.workspaceId), chatId: a.processId ?? '', revision: String(a.revision),
        updatedAt: timestampFromDate(new Date(a.updatedAt)), editable: EDITABLE_FORMATS.has(a.kind),
    });

    const fromNote = (workspaceId: string, notePath: string, mtime: number | undefined, modified?: string): Document => create(DocumentSchema, {
        id: encodeDocumentId({ kind: 'note', workspaceId, path: notePath }),
        kind: DocumentKind.NOTE, title: noteTitle(notePath), format: 'markdown', path: notePath, ...owner(workspaceId),
        revision: mtime !== undefined ? String(mtime) : '',
        updatedAt: mtime !== undefined ? timestampFromDate(new Date(mtime)) : modified ? timestampFromDate(new Date(modified)) : undefined,
        editable: true,
    });

    async function readNote(workspaceId: string, notePath: string): Promise<{ document: Document; content: string }> {
        const { json } = await rest<{ content: string; mtime: number }>(base(), `/api/workspaces/${ws(workspaceId)}/notes/content?path=${encodeURIComponent(notePath)}`);
        return { document: fromNote(workspaceId, notePath, json.mtime), content: json.content };
    }

    async function readArtifact(workspaceId: string, artifactId: string): Promise<ArtifactJson> {
        const { json } = await rest<{ artifact: ArtifactJson }>(base(), `/api/workspaces/${ws(workspaceId)}/artifacts/${encodeURIComponent(artifactId)}`);
        return json.artifact;
    }

    const impl: ServiceImpl<typeof DocumentService> = {
        async listDocuments(req) {
            const scope = await scopeOf(req);
            const documents: Document[] = [];
            if (req.kind !== DocumentKind.NOTE) {
                const query = scope.chatId ? `?processId=${encodeURIComponent(scope.chatId)}` : '';
                const { json } = await rest<{ artifacts: (ArtifactJson | null)[] }>(base(), `/api/workspaces/${ws(scope.workspaceId)}/artifacts${query}`);
                documents.push(...json.artifacts.filter((a): a is ArtifactJson => !!a).map(fromArtifact));
            }
            if (req.kind !== DocumentKind.ARTIFACT && !scope.chatId) {
                const tree = await rest<{ tree?: NoteTreeNode[] }>(base(), `/api/workspaces/${ws(scope.workspaceId)}/notes/tree`).catch(() => ({ json: { tree: [] } }));
                documents.push(...flattenPages(tree.json.tree ?? []).map(n => fromNote(scope.workspaceId, n.path, undefined, n.lastModifiedAt)));
            }
            const time = (d: Document) => Number(d.updatedAt?.seconds ?? 0n);
            return { documents: documents.sort((a, b) => time(b) - time(a)) };
        },

        async getDocument(req) {
            const ref = decodeDocumentId(req.id);
            if (ref.kind === 'note') {return readNote(ref.workspaceId, ref.path);}
            const artifact = await readArtifact(ref.workspaceId, ref.artifactId);
            return { document: fromArtifact(artifact), content: artifact.content ?? '' };
        },

        async updateDocument(req) {
            const ref = decodeDocumentId(req.id);
            if (ref.kind === 'note') {
                const expectedMtime = req.baseRevision ? Number(req.baseRevision) : undefined;
                const { status, json } = await rest<{ mtime?: number; currentMtime?: number }>(base(), `/api/workspaces/${ws(ref.workspaceId)}/notes/content`, 'PUT', {
                    path: ref.path, content: req.content, ...(Number.isFinite(expectedMtime) ? { expectedMtime } : {}),
                });
                if (status === 409) {throw new ConnectError(`document changed: now at revision ${json.currentMtime ?? ''}`, Code.Aborted);}
                return { document: fromNote(ref.workspaceId, ref.path, json.mtime) };
            }
            const current = await readArtifact(ref.workspaceId, ref.artifactId);
            if (!EDITABLE_FORMATS.has(current.kind)) {throw new ConnectError('this document can only be viewed', Code.FailedPrecondition);}
            const expectedRevision = req.baseRevision ? Number(req.baseRevision) : undefined;
            const { status, json } = await rest<{ artifact?: ArtifactJson; currentRevision?: number }>(base(),
                `/api/workspaces/${ws(ref.workspaceId)}/artifacts/${encodeURIComponent(ref.artifactId)}`, 'PUT',
                { content: req.content, ...(Number.isFinite(expectedRevision) ? { expectedRevision } : {}) });
            if (status === 409 || !json.artifact) {throw new ConnectError(`document changed: now at revision ${json.currentRevision ?? ''}`, Code.Aborted);}
            return { document: fromArtifact(json.artifact) };
        },

        async createDocument(req) {
            const scope = await scopeOf(req);
            if (req.kind === DocumentKind.NOTE) {
                if (scope.chatId) {throw new ConnectError('notes belong to a project or repo, not a chat', Code.InvalidArgument);}
                const notePath = req.path.trim().replace(/^\/+/, '');
                if (!/\.md$/i.test(notePath)) {throw new ConnectError('a note needs a path ending in .md', Code.InvalidArgument);}
                await rest(base(), `/api/workspaces/${ws(scope.workspaceId)}/notes/page`, 'POST', { path: notePath, type: 'page' });
                if (req.content) {
                    await rest(base(), `/api/workspaces/${ws(scope.workspaceId)}/notes/content`, 'PUT', { path: notePath, content: req.content });
                }
                return { document: (await readNote(scope.workspaceId, notePath)).document };
            }
            const { json } = await rest<{ canvas: ArtifactJson & { type?: string } }>(base(), `/api/workspaces/${ws(scope.workspaceId)}/canvases`, 'POST', {
                type: 'markdown', title: req.title.trim() || 'Untitled artifact', content: req.content,
                ...(scope.chatId ? { processId: scope.chatId } : {}),
            });
            return { document: fromArtifact({ ...json.canvas, kind: 'markdown' }) };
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
            const artifacts = await rest<{ artifacts: (ArtifactJson | null)[] }>(base(),
                `/api/workspaces/${ws(scope.workspaceId)}/artifacts${scope.chatId ? `?processId=${encodeURIComponent(scope.chatId)}` : ''}`);
            const byName = artifacts.json.artifacts.filter((a): a is ArtifactJson => !!a).map(fromArtifact).flatMap(d => result(d, 0, d.title));
            const byText: DocumentSearchResult[] = [];
            let truncated = false;
            if (!scope.chatId) {
                const notes = await rest<{ results?: { path: string; matches: { line: number; text: string }[] }[]; truncated?: boolean }>(base(),
                    `/api/workspaces/${ws(scope.workspaceId)}/notes/search?q=${encodeURIComponent(query)}`).catch(() => ({ json: { results: [], truncated: false } }));
                truncated = notes.json.truncated ?? false;
                for (const r of notes.json.results ?? []) {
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
            await rest(base(), `/api/workspaces/${ws(ref.workspaceId)}/notes/path?path=${encodeURIComponent(ref.path)}`, 'DELETE');
            return {};
        },
    };
    router.service(DocumentService, impl);
}
