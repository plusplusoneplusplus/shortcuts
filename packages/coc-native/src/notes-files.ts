/**
 * What a workspace's notes keep beside their text, in Rust
 * (`rust/core/src/notes_files`, `rust/core/src/store/note_chat.rs`):
 *
 * - comments: a note's `.comments.json`, both file versions, and which notes
 *   a workspace may annotate ({@link readNoteComments});
 * - attachments: images and PDFs ({@link saveNoteAttachment});
 * - chats bound to notes ({@link NoteChatBindingStore}) and the note paths
 *   they are keyed on;
 * - search scopes: which index covers which root and when it refreshes
 *   ({@link createNoteSearchScopes}).
 *
 * Pinned by `rust/core/tests/fixtures/notes_files/golden.json`. There is no
 * JavaScript fallback.
 */

import * as crypto from 'crypto';
import * as os from 'os';
import type { CommentErrorResult, CommentMutation, CommentMutationResult } from './comments';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { observed } from './observe';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

const FUNCTIONS = [
    'readNoteCommentsJson', 'addNoteCommentJson', 'mutateNoteCommentJson', 'newNoteCommentJson', 'saveNoteAttachment', 'noteAttachmentFile',
    'normalizeNotePath', 'notePathSection', 'NativeNoteChatBindingsHandle', 'NativeNoteSearchScopes',
] as const;

export type NativeNotesFilesAddon = Pick<typeof Bindings, (typeof FUNCTIONS)[number]>;

/** Load the notes files capability, or throw a {@link NativeAddonLoadError}. */
export function loadNativeNotesFiles(): NativeNotesFilesAddon {
    const addon = loadNativeAddon() as Partial<NativeNotesFilesAddon> | null;
    if (FUNCTIONS.every(name => typeof addon?.[name] === 'function')) return addon as NativeNotesFilesAddon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} does not export the notes files capability.\n` +
        'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** The notes root a request names; Rust resolves it as `resolveNotesRoot` does. */
export type NoteRootRequest = Bindings.NoteRootRequest;

/** A request refused, with the HTTP status to answer. */
export class NoteRequestError extends Error {
    constructor(message: string, readonly statusCode: number) {
        super(message);
        this.name = 'NoteRequestError';
    }
}

function refuse({ error, statusCode }: { error?: string; statusCode?: number }): void {
    if (typeof error === 'string') throw new NoteRequestError(error, statusCode ?? 400);
}

// ── Comments ────────────────────────────────────────────────────────────────

/** Anchor that locates a comment within a note's text. */
export interface TextAnchor {
    /** The exact text that was highlighted when the comment was created. */
    quotedText: string;
    /** ~50 characters of context before the highlighted text. */
    prefix: string;
    /** ~50 characters of context after the highlighted text. */
    suffix: string;
}

/**
 * A note's comments, oldest version 1 threads converted to the shared comment
 * shape. `notePath` is relative to the root, or absolute on the default root.
 * Throws {@link NoteRequestError} when the root or the note is not allowed.
 */
export async function readNoteComments<C extends object>(request: NoteRootRequest, notePath: string): Promise<C[]> {
    return commentsAnswer(await loadNativeNotesFiles().readNoteCommentsJson(request, os.homedir(), notePath));
}

function commentsAnswer<T>(read: Bindings.NoteCommentsRead): T {
    refuse(read);
    // Not JSON: parse it here so the error is the engine's own.
    return JSON.parse(read.commentsJson ?? read.invalidText ?? '');
}

/** Add a comment to a note, in one step: coc-server can change the same file. */
export async function addNoteComment(request: NoteRootRequest, notePath: string, comment: object): Promise<void> {
    commentsAnswer(await loadNativeNotesFiles().addNoteCommentJson(request, os.homedir(), notePath, JSON.stringify(comment)));
}

/** `mutateComments` on one of a note's comments, in one step. */
export async function mutateNoteComment<C extends object>(
    request: NoteRootRequest,
    notePath: string,
    commentId: string,
    mutation: CommentMutation,
): Promise<Omit<CommentMutationResult<C>, 'comments' | 'index'> | CommentErrorResult> {
    return commentsAnswer(await loadNativeNotesFiles().mutateNoteCommentJson(
        request, os.homedir(), notePath, commentId, JSON.stringify(mutation), new Date().toISOString(),
    ));
}

/** A new open comment from a request body, or what the body is missing. */
export function newNoteComment<C extends object>(body: object): C | { error: string } {
    return JSON.parse(loadNativeNotesFiles().newNoteCommentJson(JSON.stringify(body), crypto.randomUUID(), new Date().toISOString()));
}

// ── Attachments ─────────────────────────────────────────────────────────────

/**
 * Store an image (up to 10 MB) or PDF (up to 50 MB) in the root's attachment
 * folder under a fresh name; only `fileName`'s extension is used. Answers the
 * root-relative path the note references.
 */
export async function saveNoteAttachment(
    request: NoteRootRequest,
    fileName: string,
    data: Buffer,
): Promise<{ path: string; rootId: string }> {
    const saved = await loadNativeNotesFiles().saveNoteAttachment(request, fileName, data);
    refuse(saved);
    return { path: saved.path!, rootId: saved.rootId! };
}

/** The file behind an attachment path, which must be in the root's attachment folder. It may be missing. */
export async function noteAttachmentFile(request: NoteRootRequest, attachmentPath: string): Promise<string> {
    const file = await loadNativeNotesFiles().noteAttachmentFile(request, attachmentPath);
    refuse(file);
    return file.path!;
}

// ── Note paths and chat bindings ────────────────────────────────────────────

/**
 * A root-relative note path with forward slashes only. Null when it is not a
 * string, is empty or absolute, or has `.` or `..` segments.
 */
export function normalizeRelativeNotePath(input: unknown): string | null {
    return typeof input === 'string' ? loadNativeNotesFiles().normalizeNotePath(input) : null;
}

/**
 * The folder a normalized note path sits in: what a `per-section` chat binds
 * to. The nearest parent, so `A/b/note.md` belongs to `A/b`, not to `A`. Null
 * for a note at the notes root.
 */
export function noteSectionPath(notePath: string): string | null {
    return loadNativeNotesFiles().notePathSection(notePath);
}

/** The chat bound to a note or section. `taskId` is the chat's task id. */
export interface NoteChatBinding {
    taskId: string;
    /** ISO-8601. */
    createdAt: string;
}

/**
 * Chats bound to notes (`note_chat_bindings`), per workspace. Paths are
 * normalized first ({@link normalizeRelativeNotePath}); a folder path is a
 * section's binding.
 */
export class NoteChatBindingStore {
    private readonly handle: Bindings.NativeNoteChatBindingsHandle;

    constructor(database: NativeDatabase) {
        const { NativeNoteChatBindingsHandle } = loadNativeNotesFiles();
        this.handle = observed(new NativeNoteChatBindingsHandle(nativeDatabaseHandle(database)), 'noteChat');
    }

    list(workspaceId: string): Record<string, NoteChatBinding> {
        const rows = withSqliteError(() => this.handle.list(workspaceId));
        return Object.fromEntries(rows.map(({ notePath, taskId, createdAt }) => [notePath, { taskId, createdAt }]));
    }

    get(workspaceId: string, notePath: string): NoteChatBinding | undefined {
        const row = withSqliteError(() => this.handle.get(workspaceId, notePath));
        return row ? { taskId: row.taskId, createdAt: row.createdAt } : undefined;
    }

    /** Bind a path to a chat, replacing the binding it had. */
    bind(workspaceId: string, notePath: string, taskId: string): void {
        withSqliteError(() => this.handle.bind(workspaceId, notePath, taskId, new Date().toISOString()));
    }

    /** Whether there was a binding. */
    unbind(workspaceId: string, notePath: string): boolean {
        return withSqliteError(() => this.handle.unbind(workspaceId, notePath));
    }

    /** Remove every binding to a chat, e.g. when it is deleted. Returns how many. */
    unbindByTask(workspaceId: string, taskId: string): number {
        return withSqliteError(() => this.handle.unbindTask(workspaceId, taskId));
    }

    /** A note was renamed: move its binding, replacing one at the new path. */
    renamePath(workspaceId: string, oldPath: string, newPath: string): number {
        return withSqliteError(() => this.handle.renamePath(workspaceId, oldPath, newPath));
    }

    /** A folder was renamed: move the bindings under it and its section's own. Returns how many. */
    renamePrefix(workspaceId: string, oldFolder: string, newFolder: string): number {
        return withSqliteError(() => this.handle.renameFolder(workspaceId, oldFolder, newFolder));
    }

    /** A folder was deleted: remove the bindings under it and its section's own. Returns how many. */
    deletePrefix(workspaceId: string, folder: string): number {
        return withSqliteError(() => this.handle.deleteFolder(workspaceId, folder));
    }
}

// ── Search scopes ───────────────────────────────────────────────────────────

/** Which notes roots have a search index, and when each refreshes. No I/O. */
export type NoteSearchScopes = Bindings.NativeNoteSearchScopes;
export type NoteSearchScope = Bindings.NoteSearchScope;
/** An index refresh to run: `files`, or the whole index without them. */
export type NoteSearchRefresh = Bindings.NoteSearchRefresh;

export function createNoteSearchScopes(): NoteSearchScopes {
    return new (loadNativeNotesFiles().NativeNoteSearchScopes)();
}
