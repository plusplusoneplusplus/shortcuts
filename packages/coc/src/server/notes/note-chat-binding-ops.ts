/**
 * Note -> chat task bindings. Bindings are normally created server-side as a
 * side effect of enqueueing a chat task whose payload carries
 * `context.noteChat.notePath`. The one case that needs an explicit write is
 * widening an existing chat's scope (a per-note chat becoming its folder's
 * section chat), done with FileService.UpdateFile mask `note_chat`.
 */

import { type NativeDatabase, type NoteChatBinding, NoteChatBindingStore } from '@plusplusoneplusplus/coc-native';

/** Note and section chat bindings, as FileService serves them on notes roots. */
export interface NoteChatOps {
    /** Every binding in a workspace's notes, keyed by note (or section folder) path. */
    list(workspaceId: string): Record<string, NoteChatBinding>;
    /** Binds an existing chat to a path (widening a note chat to its section); returns the binding. */
    bind(workspaceId: string, notePath: string, taskId: string): NoteChatBinding;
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
