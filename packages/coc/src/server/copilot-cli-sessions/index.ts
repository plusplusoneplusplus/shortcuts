/**
 * Copilot CLI sessions for ChatService: list the sessions on this machine
 * for a repo's chat list, and import one into the repo as a chat. Reading
 * `~/.copilot` and building the chat are native (`src/cli-sessions.ts` in
 * coc-native); this joins them with the process store.
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { generateTaskId, toQueueProcessId, type AIProcess, type ProcessStore } from '@plusplusoneplusplus/forge';
import { CopilotCliSessions, isSafeCopilotSessionId, type CopilotCliSessionInfo } from '@plusplusoneplusplus/coc-native';

export interface CopilotCliListOptions {
    /** Only sessions started in the repo's folder or below it. */
    repoFolderOnly?: boolean;
    query?: string;
    offset?: number;
    limit?: number;
}

export interface CopilotCliSessionOps {
    list(repoId: string, options?: CopilotCliListOptions): Promise<{ sessions: CopilotCliSessionInfo[]; total: number }>;
    import(repoId: string, sessionId: string): Promise<{ chatId: string; created: boolean }>;
}

export interface CopilotCliSessionOpsOptions {
    store: ProcessStore;
    /** `session-state` folder; default `~/.copilot/session-state` (tests pass a fixture). */
    sessionStateDir?: string;
}

/**
 * Native session id -> chat id for one repo's chats that already stand for a
 * Copilot session: imports (`metadata.importedFrom`) first, then chats CoC ran
 * on that session (`sdkSessionId`). Per repo, so one session can be imported
 * into several repos.
 */
async function importedSessionChatIds(store: ProcessStore, workspaceId: string): Promise<Map<string, string>> {
    const processes = (await store.getAllProcesses({ workspaceId, exclude: ['conversation'] }))
        .filter(proc => (proc.metadata?.workspaceId ?? workspaceId) === workspaceId);
    const byNativeId = new Map<string, string>();
    for (const proc of processes) {
        const nativeId = (proc.metadata?.importedFrom as { nativeSessionId?: unknown } | undefined)?.nativeSessionId;
        if (typeof nativeId === 'string' && nativeId) {byNativeId.set(nativeId, proc.id);}
    }
    for (const proc of processes) {
        if (proc.sdkSessionId && !byNativeId.has(proc.sdkSessionId)) {byNativeId.set(proc.sdkSessionId, proc.id);}
    }
    return byNativeId;
}

export function createCopilotCliSessionOps({ store, sessionStateDir }: CopilotCliSessionOpsOptions): CopilotCliSessionOps {
    const sessions = new CopilotCliSessions(sessionStateDir);
    const importsInFlight = new Map<string, Promise<{ chatId: string; created: boolean }>>();

    async function repoRoot(repoId: string): Promise<string> {
        const workspace = (await store.getWorkspaces()).find(w => w.id === repoId);
        if (!workspace) {throw new ConnectError(`no repo ${repoId}`, Code.NotFound);}
        return workspace.rootPath;
    }

    async function importSession(repoId: string, sessionId: string): Promise<{ chatId: string; created: boolean }> {
        const workingDirectory = await repoRoot(repoId);
        const existing = (await importedSessionChatIds(store, repoId)).get(sessionId);
        if (existing) {return { chatId: existing, created: false };}
        const chat = await sessions.importChat<AIProcess>(sessionId, {
            id: toQueueProcessId(generateTaskId()), workspaceId: repoId, workingDirectory, nowMs: Date.now(),
        });
        if (!chat) {throw new ConnectError(`Copilot CLI session ${sessionId} has no readable history`, Code.NotFound);}
        await store.addProcess(chat);
        // The user opened it to import it: not an unread completion.
        const seen = (store as { markManySeen?: (entries: Array<{ processId: string; seenAt: string }>) => void }).markManySeen;
        try { seen?.call(store, [{ processId: chat.id, seenAt: chat.endTime!.toISOString() }]); } catch { /* read state is best effort */ }
        return { chatId: chat.id, created: true };
    }

    return {
        async list(repoId, options = {}) {
            const root = await repoRoot(repoId);
            const hidden = [...(await importedSessionChatIds(store, repoId)).keys()];
            return sessions.list({ root, hidden, ...options });
        },

        import(repoId, sessionId) {
            if (!isSafeCopilotSessionId(sessionId)) {return Promise.reject(new ConnectError('invalid session id', Code.InvalidArgument));}
            const key = `${repoId}\u0000${sessionId}`;
            let run = importsInFlight.get(key);
            if (!run) {
                run = importSession(repoId, sessionId).finally(() => importsInFlight.delete(key));
                importsInFlight.set(key, run);
            }
            return run;
        },
    };
}
