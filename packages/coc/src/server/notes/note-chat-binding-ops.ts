/**
 * Note -> chat task bindings. Bindings are normally created server-side as a
 * side effect of enqueueing a chat task whose payload carries
 * `context.noteChat.notePath`. The one case that needs an explicit write is
 * widening an existing chat's scope (a per-note chat becoming its folder's
 * section chat), done with FileService.UpdateFile mask `note_chat`.
 */

import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { NoteChatBindingStore } from './note-chat-binding-store';

/**
 * Normalize a relative note path: forward slashes only, no leading slash,
 * collapse consecutive slashes, reject absolute paths and `..` traversal.
 * Returns null for invalid input.
 */
export function normalizeRelativeNotePath(input: unknown): string | null {
    if (typeof input !== 'string' || input.length === 0) return null;
    const fwd = input.replace(/\\/g, '/');
    if (fwd.startsWith('/')) return null;
    const segments = fwd.split('/').filter(seg => seg.length > 0);
    if (segments.length === 0) return null;
    for (const seg of segments) {
        if (seg === '.' || seg === '..') return null;
    }
    return segments.join('/');
}

/**
 * Nearest-parent folder of an already-normalized note path — the key a
 * `per-section` chat binds to. Returns null for a note sitting at the notes
 * root, which has no section.
 *
 * Nearest parent, not the top-level folder: `MultiModal/sub/note.md` belongs to
 * `MultiModal/sub`. A chat bound to `MultiModal` therefore does not pick up
 * notes under `MultiModal/sub` — they are a section of their own.
 */
export function noteSectionPath(notePath: string): string | null {
    const idx = notePath.lastIndexOf('/');
    return idx > 0 ? notePath.slice(0, idx) : null;
}


/** Note and section chat bindings, as FileService serves them on notes roots. */
export interface NoteChatOps {
    /** Every binding in a workspace's notes, keyed by note (or section folder) path. */
    list(workspaceId: string): Record<string, { taskId: string; createdAt: string }>;
    /** Binds an existing chat to a path (widening a note chat to its section); returns the binding. */
    bind(workspaceId: string, notePath: string, taskId: string): { taskId: string; createdAt: string };
    unbind(workspaceId: string, notePath: string): void;
}

/** `db` is read on first use, so servers whose store has no database still start. */
export function createNoteChatOps(db: () => NativeDatabase): NoteChatOps {
    let store: NoteChatBindingStore | undefined;
    const bindings = () => (store ??= new NoteChatBindingStore(db()));
    return {
        list: workspaceId => bindings().list(workspaceId),
        bind(workspaceId, notePath, taskId) {
            bindings().bind(workspaceId, notePath, taskId);
            return bindings().get(workspaceId, notePath) ?? { taskId, createdAt: new Date().toISOString() };
        },
        unbind(workspaceId, notePath) {
            bindings().unbind(workspaceId, notePath);
        },
    };
}
