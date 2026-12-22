/**
 * Notes file operations behind FileService's NOTES root: tree, read, write,
 * create, rename, delete, sibling order and search for one workspace's notes
 * root (the default managed root or a named one).
 *
 * Every filesystem step (path containment, atomic autosave, sidecar carry-along,
 * `.order.json` upkeep) lives in the native `notes_fs` core. What stays here is
 * workspace and root resolution, system-folder setup and the SQLite chat-binding
 * cascade, which the native layer cannot reach.
 */

import { mkdir } from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { loadNativeNotesFs, toNotesFsError } from '@plusplusoneplusplus/coc-native';
import { readRepoPreferences } from '../preferences-handler';
import { SYSTEM_FOLDER_NAMES } from './notes-constants';
import { NoteAttachmentError, saveNoteAttachment } from './notes-image-handler';
import { NoteChatBindingStore } from './note-chat-binding-store';
import { isRootResolveError, resolveNotesRoot } from '@plusplusoneplusplus/coc-native';
import type { NotesSearchService } from './notes-search-service';
import { shapeNotesTree, type TreeNode } from './notes-tree';

/**
 * Directories an absolute content path may live under on the default root.
 *
 * Only the default root has the absolute-path escape hatch (chat-created and
 * session-state files); the native core applies the containment check.
 */
export function contentAllowedPrefixes(dataDir: string, workspaceId: string, wsRootPath?: string): string[] {
    const prefixes = [path.join(dataDir, 'repos', workspaceId), path.join(os.homedir(), '.copilot')];
    if (wsRootPath) {prefixes.push(wsRootPath);}
    return prefixes;
}

/** A failed notes operation, with the HTTP-style status the notes core reports. */
export class NotesOpError extends Error {
    constructor(message: string, readonly statusCode: number) {
        super(message);
        this.name = 'NotesOpError';
    }
}

/** A write based on a stale mtime: the note as it is now. */
export class NotesConflictError extends NotesOpError {
    constructor(readonly currentMtime: number, readonly currentContent: string) {
        super('the note changed since it was read', 409);
        this.name = 'NotesConflictError';
    }
}

export interface NotesTreeResult {
    tree: TreeNode[];
    /** Absolute path of the root on this server. */
    notesRoot: string;
    rootId: string;
    /** System folders of the default root (empty for named roots). */
    systemFolders: string[];
}

export interface NotesSearchHit {
    path: string;
    matches: Array<{ line: number; text: string }>;
}

export interface NotesFileOps {
    tree(workspaceId: string, root?: string): Promise<NotesTreeResult>;
    read(workspaceId: string, notePath: string, root?: string): Promise<{ content: string; mtime: number }>;
    /** Writes a note; `expectedMtime` makes it fail with {@link NotesConflictError} when the note changed. */
    write(workspaceId: string, notePath: string, content: string, expectedMtime?: number, root?: string): Promise<{ mtime: number }>;
    create(workspaceId: string, notePath: string, type: 'notebook' | 'section' | 'page', root?: string): Promise<{ path: string; type: string }>;
    rename(workspaceId: string, oldPath: string, newPath: string, root?: string): Promise<{ newPath: string; bindingsMoved: number }>;
    remove(workspaceId: string, notePath: string, root?: string): Promise<void>;
    order(workspaceId: string, parentPath: string, order: string[], root?: string): Promise<void>;
    search(workspaceId: string, query: string, root?: string): Promise<{ results: NotesSearchHit[]; truncated: boolean }>;
    /** Stores an image or PDF in the root's attachment folder under a fresh name; only `fileName`'s extension is used. */
    saveAttachment(workspaceId: string, fileName: string, data: Buffer, root?: string): Promise<{ path: string }>;
}

export interface NotesFileOpsDeps {
    store: ProcessStore;
    dataDir: string;
    searchService: Pick<NotesSearchService, 'search'>;
}

async function native<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (err) {
        const { statusCode, message } = toNotesFsError(err);
        throw new NotesOpError(message, statusCode);
    }
}

export function createNotesFileOps(deps: NotesFileOpsDeps): NotesFileOps {
    const { store, dataDir } = deps;
    // Bindings live in the process store's database. Without it the cascade is
    // off: rename and delete still succeed on disk.
    let bindings: NoteChatBindingStore | null = null;
    try {
        bindings = new NoteChatBindingStore(store.getDatabase());
    } catch {
        bindings = null;
    }

    async function resolve(workspaceId: string, root?: string) {
        const ws = (await store.getWorkspaces()).find(w => w.id === workspaceId);
        if (!ws) {throw new NotesOpError('Workspace not found', 404);}
        const prefs = readRepoPreferences(dataDir, ws.id);
        const resolved = resolveNotesRoot(dataDir, ws.id, ws.rootPath, root || undefined, prefs.additionalNotesRoots);
        if (isRootResolveError(resolved)) {throw new NotesOpError(resolved.error, resolved.statusCode);}
        return { ws, resolved };
    }

    const required = (value: string, name: string) => {
        if (!value) {throw new NotesOpError(`Missing required field: ${name}`, 400);}
        return value;
    };

    return {
        async tree(workspaceId, root) {
            const { resolved } = await resolve(workspaceId, root);
            const notesRoot = resolved.absolutePath;
            await mkdir(notesRoot, { recursive: true });
            // System folders exist only in the default managed root.
            if (resolved.isDefault) {
                await Promise.all(SYSTEM_FOLDER_NAMES.map(name => mkdir(path.join(notesRoot, name), { recursive: true })));
            }
            const scan = await native(() => loadNativeNotesFs().notesTree(notesRoot, { isDefaultRoot: resolved.isDefault }));
            return {
                tree: shapeNotesTree(scan, { applyExplicitOrder: true }),
                notesRoot,
                rootId: resolved.rootId,
                systemFolders: resolved.isDefault ? [...SYSTEM_FOLDER_NAMES] : [],
            };
        },

        async read(workspaceId, notePath, root) {
            required(notePath, 'path');
            const { ws, resolved } = await resolve(workspaceId, root);
            const note = await native(() => loadNativeNotesFs().readNote(resolved.absolutePath, notePath, {
                isDefaultRoot: resolved.isDefault,
                allowedPrefixes: contentAllowedPrefixes(dataDir, ws.id, ws.rootPath),
            }));
            return { content: note.content, mtime: note.mtimeMs };
        },

        async write(workspaceId, notePath, content, expectedMtime, root) {
            required(notePath, 'path');
            const { ws, resolved } = await resolve(workspaceId, root);
            const result = await native(() => loadNativeNotesFs().writeNote(resolved.absolutePath, notePath, content, expectedMtime, {
                isDefaultRoot: resolved.isDefault,
                allowedPrefixes: contentAllowedPrefixes(dataDir, ws.id, ws.rootPath),
            }));
            if (result.status === 'conflict') {
                throw new NotesConflictError(result.currentMtime ?? 0, result.currentContent ?? '');
            }
            return { mtime: result.mtimeMs ?? Date.now() };
        },

        async create(workspaceId, notePath, type, root) {
            required(notePath, 'path');
            const { resolved } = await resolve(workspaceId, root);
            const created = await native(() => loadNativeNotesFs().createNotesEntry(resolved.absolutePath, notePath, type, {
                isDefaultRoot: resolved.isDefault,
                systemFolderNames: SYSTEM_FOLDER_NAMES,
            }));
            return { path: created.path, type: created.kind };
        },

        async rename(workspaceId, oldPath, newPath, root) {
            required(oldPath, 'oldPath');
            required(newPath, 'newPath');
            const { ws, resolved } = await resolve(workspaceId, root);
            const renamed = await native(() => loadNativeNotesFs().renameNotesEntry(resolved.absolutePath, oldPath, newPath, {
                isDefaultRoot: resolved.isDefault,
                systemFolderNames: SYSTEM_FOLDER_NAMES,
            }));
            let bindingsMoved = 0;
            if (bindings && renamed.kind) {
                bindingsMoved = renamed.kind === 'dir'
                    ? bindings.renamePrefix(ws.id, renamed.oldRel, renamed.newRel)
                    : bindings.renamePath(ws.id, renamed.oldRel, renamed.newRel);
            }
            return { newPath: renamed.effectiveNewPath, bindingsMoved };
        },

        async remove(workspaceId, notePath, root) {
            required(notePath, 'path');
            const { ws, resolved } = await resolve(workspaceId, root);
            const deleted = await native(() => loadNativeNotesFs().deleteNotesEntry(resolved.absolutePath, notePath, {
                isDefaultRoot: resolved.isDefault,
                systemFolderNames: SYSTEM_FOLDER_NAMES,
            }));
            // Drop per-note chat bindings for the deleted entry; the chats stay.
            if (bindings) {
                if (deleted.kind === 'dir') {
                    bindings.deletePrefix(ws.id, deleted.rel);
                } else {
                    bindings.unbind(ws.id, deleted.rel);
                }
            }
        },

        async order(workspaceId, parentPath, order, root) {
            const { resolved } = await resolve(workspaceId, root);
            await native(() => loadNativeNotesFs().writeNotesOrder(resolved.absolutePath, parentPath, order, {
                isDefaultRoot: resolved.isDefault,
                systemFolderNames: SYSTEM_FOLDER_NAMES,
            }));
        },

        async saveAttachment(workspaceId, fileName, data, root) {
            const ws = (await store.getWorkspaces()).find(w => w.id === workspaceId);
            if (!ws) {throw new NotesOpError('Workspace not found', 404);}
            try {
                return await saveNoteAttachment(dataDir, ws, root || undefined, fileName, data);
            } catch (err) {
                if (err instanceof NoteAttachmentError) {throw new NotesOpError(err.message, err.statusCode);}
                throw err;
            }
        },

        async search(workspaceId, query, root) {
            required(query, 'q');
            const { ws, resolved } = await resolve(workspaceId, root);
            try {
                return await deps.searchService.search({
                    workspaceId: ws.id,
                    rootId: resolved.rootId,
                    absolutePath: resolved.absolutePath,
                    isDefault: resolved.isDefault,
                    isTaskDerived: resolved.isTaskDerived,
                }, query);
            } catch (err) {
                throw new NotesOpError(`Failed to search notes: ${err instanceof Error ? err.message : String(err)}`, 500);
            }
        },
    };
}
