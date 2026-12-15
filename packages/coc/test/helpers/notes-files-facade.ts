/**
 * Test-only copy of the dashboard's notes files client
 * (coc-dashboard src/react/features/notes/notesFiles.ts), for server suites
 * written against the old notes routes.
 *
 * The REST notes client's file calls (`client.notes.getTree`, `getContent`,
 * `saveContent`, ... in coc-client) over FileService with a NOTES root,
 * keeping the REST answers: a nested tree of notebooks, sections and pages,
 * mtimes as numbers, search hits grouped by note. Lets the dashboard move onto
 * the RPC without changing its notes shapes. Browser-safe.
 */
import { Code, ConnectError, type Client } from '@connectrpc/connect';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { RootKind, type FileService, type File, type RootInfo } from '@plusplusoneplusplus/coc-api';

export type NotesNodeType = 'notebook' | 'section' | 'page';

export interface NotesTreeNode {
    name: string;
    path: string;
    type: NotesNodeType;
    children?: NotesTreeNode[];
    lastModifiedAt?: string;
}

export interface NotesSearchHits {
    results: Array<{ path: string; matches: Array<{ line: number; text: string }> }>;
    truncated: boolean;
}

/** A save based on a stale mtime; carries the note as it is now (the old REST 409 body). */
export class NotesConflict extends Error {
    readonly status = 409;
    readonly reason = 'mtime_mismatch';
    constructor(readonly currentMtime: number, readonly currentContent: string) {
        super('conflict');
        this.name = 'NotesConflict';
    }
}

const parentOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const mtimeOf = (f: File | undefined) => (f?.revision ? Number(f.revision) : 0);

/** Rebuilds the nested notes tree from a depth-first recursive listing. */
export function notesTreeOf(files: readonly File[]): NotesTreeNode[] {
    const top: NotesTreeNode[] = [];
    const folders = new Map<string, NotesTreeNode>();
    for (const f of files) {
        const parent = parentOf(f.path);
        const siblings = parent ? folders.get(parent)?.children : top;
        if (!siblings) {continue;}
        const node: NotesTreeNode = f.isDir
            ? { name: f.name, path: f.path, type: parent ? 'section' : 'notebook', children: [] }
            : { name: f.name, path: f.path, type: 'page', ...(f.updatedAt ? { lastModifiedAt: timestampDate(f.updatedAt).toISOString() } : {}) };
        if (f.isDir) {folders.set(f.path, node);}
        siblings.push(node);
    }
    return top;
}

export function createNotesFilesFacade(rpc: Client<typeof FileService>) {
    const root = (ws: string, name?: string) => ({ kind: RootKind.NOTES, id: ws, name: name ?? '' });

    return {
        async getTree(ws: string, rootName?: string) {
            const res = await rpc.listFiles({ root: root(ws, rootName), recursive: true });
            return {
                tree: notesTreeOf(res.files),
                notesRoot: res.rootPath,
                systemFolders: res.files.filter(f => f.system).map(f => f.path),
                rootId: rootName || 'default',
            };
        },

        async getContent(ws: string, path: string, rootName?: string) {
            const res = await rpc.getFile({ root: root(ws, rootName), path });
            return { content: res.content, path, mtime: mtimeOf(res.file) };
        },

        /** Saves a note; with `expectedMtime`, a changed note throws {@link NotesConflict}. */
        async saveContent(ws: string, path: string, content: string, expectedMtime?: number, rootName?: string) {
            try {
                const res = await rpc.updateFile({
                    root: root(ws, rootName), path, content, updateMask: { paths: ['content'] },
                    baseRevision: expectedMtime === undefined ? '' : String(expectedMtime),
                });
                return { path, updated: true, mtime: mtimeOf(res.file) };
            } catch (err) {
                if (err instanceof ConnectError && err.code === Code.Aborted) {
                    const now = await rpc.getFile({ root: root(ws, rootName), path });
                    throw new NotesConflict(mtimeOf(now.file), now.content);
                }
                throw err;
            }
        },

        async createNode(ws: string, path: string, type: NotesNodeType, rootName?: string) {
            const res = await rpc.createFile({ root: root(ws, rootName), path, isDir: type !== 'page' });
            return { path: res.file?.path ?? path, type };
        },

        /**
         * Stores an image or PDF given as a base64 `data:` URL in the root's
         * attachment folder; answers the root-relative path to reference.
         */
        async uploadAttachment(ws: string, dataUrl: string, rootName?: string) {
            const match = /^data:(image\/([\w+.-]+)|application\/pdf);base64,(.+)$/s.exec(dataUrl);
            if (!match) {throw new Error('Invalid data URL format — expected data:image/<type>;base64,... or data:application/pdf;base64,...');}
            const subtype = (match[2] ?? 'pdf').toLowerCase();
            const ext = subtype === 'jpeg' ? 'jpg' : subtype === 'svg+xml' ? 'svg' : subtype;
            const res = await rpc.createFile({ root: root(ws, rootName), path: `attachment.${ext}`, content: match[3], binary: true });
            return { path: res.file?.path ?? '' };
        },

        async renameNode(ws: string, oldPath: string, newPath: string, rootName?: string) {
            const res = await rpc.updateFile({ root: root(ws, rootName), path: oldPath, file: { path: newPath }, updateMask: { paths: ['path'] } });
            return { oldPath, newPath: res.file?.path ?? newPath };
        },

        async deleteNode(ws: string, path: string, rootName?: string): Promise<void> {
            await rpc.deleteFile({ root: root(ws, rootName), path });
        },

        async reorder(ws: string, parentPath: string, order: string[], rootName?: string) {
            await rpc.updateFile({ root: root(ws, rootName), path: parentPath, file: { order }, updateMask: { paths: ['order'] } });
            return { parentPath, order: [...order] };
        },

        /** Name and content matches, grouped by note (line 0 = the note's name). */
        async search(ws: string, query: string, rootName?: string): Promise<NotesSearchHits> {
            const [names, content] = await Promise.all([
                rpc.searchFiles({ root: root(ws, rootName), query }),
                rpc.searchFiles({ root: root(ws, rootName), query, content: true }),
            ]);
            const byPath = new Map<string, Array<{ line: number; text: string }>>();
            for (const r of [...names.results, ...content.results]) {
                const list = byPath.get(r.path) ?? [];
                list.push({ line: r.line, text: r.text });
                byPath.set(r.path, list);
            }
            return {
                results: [...byPath].map(([path, matches]) => ({ path, matches: matches.sort((a, b) => a.line - b.line) })),
                truncated: names.truncated || content.truncated,
            };
        },

        /** The notes roots (default, task-derived, added folders) in the old `/notes/roots` shape. */
        async listRoots(ws: string): Promise<{ roots: NotesRootEntryJson[]; maxAdditionalRoots: number }> {
            const res = await rpc.listRoots({ kind: RootKind.NOTES, id: ws });
            return { roots: res.roots.map(rootEntryOf), maxAdditionalRoots: res.maxAdditional };
        },

        async addRoot(ws: string, rootPath: string): Promise<NotesRootEntryJson> {
            const res = await rpc.createRoot({ kind: RootKind.NOTES, id: ws, path: rootPath });
            return res.root ? rootEntryOf(res.root) : { rootId: rootPath, label: rootPath, isDefault: false };
        },

        async removeRoot(ws: string, rootPath: string): Promise<{ removed: string }> {
            await rpc.deleteRoot({ root: root(ws, rootPath) });
            return { removed: rootPath.replace(/\\/g, '/').replace(/\/+$/, '') };
        },

        /**
         * The first {@link NOTE_PREVIEW_CHARS} characters of a note, or else of
         * a repo file at the same path, for hover previews.
         */
        async filePreview(ws: string, path: string): Promise<NoteFilePreview> {
            const head = (content: string) => content.slice(0, NOTE_PREVIEW_CHARS);
            const read = (kind: RootKind) => rpc.getFile({ root: { kind, id: ws }, path }).then(
                res => (res.binary ? undefined : res.content),
                (err: unknown) => {
                    const code = ConnectError.from(err).code;
                    if (code === Code.NotFound || code === Code.InvalidArgument) {return undefined;}
                    throw err;
                },
            );
            const note = await read(RootKind.NOTES);
            if (note !== undefined) {return { content: head(note), exists: true, type: 'note' };}
            const file = await read(RootKind.REPO);
            if (file !== undefined) {return { content: head(file), exists: true, type: 'file' };}
            return { content: '', exists: false, type: 'file' };
        },

        /** Note and section chat bindings, keyed by path (`GET .../notes/chat-bindings`). */
        async listChatBindings(ws: string): Promise<{ bindings: Record<string, { taskId: string; createdAt: string }> }> {
            const res = await rpc.listFiles({ root: root(ws), noteChats: true });
            return {
                bindings: Object.fromEntries(res.files.filter(f => f.noteChat?.chatId).map(f => [f.path, {
                    taskId: f.noteChat!.chatId, createdAt: f.noteChat!.createdAt ? timestampDate(f.noteChat!.createdAt).toISOString() : '',
                }])),
            };
        },

        /** Binds an existing chat to a note or folder path (widening a note chat to its section). */
        async setChatBinding(ws: string, notePath: string, taskId: string): Promise<{ notePath: string; taskId: string; createdAt: string }> {
            const { file } = await rpc.updateFile({ root: root(ws), path: notePath, file: { noteChat: { chatId: taskId } }, updateMask: { paths: ['note_chat'] } });
            const bound = file?.noteChat;
            return { notePath: file?.path ?? notePath, taskId: bound?.chatId ?? taskId, createdAt: bound?.createdAt ? timestampDate(bound.createdAt).toISOString() : '' };
        },

        /** Clears a note or section chat binding. */
        async deleteChatBinding(ws: string, notePath: string): Promise<void> {
            await rpc.updateFile({ root: root(ws), path: notePath, file: { noteChat: { chatId: '' } }, updateMask: { paths: ['note_chat'] } });
        },
    };
}

/** How much of a file a hover preview shows. */
export const NOTE_PREVIEW_CHARS = 4096;

export interface NoteFilePreview {
    content: string;
    exists: boolean;
    type: 'note' | 'file';
}

export interface NotesRootEntryJson {
    rootId: string;
    label: string;
    isDefault: boolean;
    isProtected?: boolean;
}

function rootEntryOf(info: RootInfo): NotesRootEntryJson {
    const entry: NotesRootEntryJson = {
        rootId: info.isDefault ? 'default' : info.root?.name ?? '',
        label: info.label,
        isDefault: info.isDefault,
    };
    if (info.protected) {entry.isProtected = true;}
    return entry;
}

export type NotesFilesFacade = ReturnType<typeof createNotesFilesFacade>;
