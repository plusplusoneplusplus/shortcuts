/**
 * Copilot CLI sessions for ChatService: list the sessions on this machine
 * for a repo's chat list, and import one into the repo as a chat.
 */

import * as fs from 'fs';
import { Code, ConnectError } from '@connectrpc/connect';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { readCopilotSessionState } from '@plusplusoneplusplus/coc-native';
import { CopilotCliSessionIndex, isFolderWithin, isSafeSessionId, type CopilotCliSessionInfo } from './session-list';
import { buildImportedCopilotChatProcess, importedSessionChatIds, type CliConversationTurn } from './session-import';

export { CopilotCliSessionIndex, defaultCopilotSessionStateDir, isFolderWithin } from './session-list';
export type { CopilotCliSessionInfo } from './session-list';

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
    /** Reads a session's history; default coc-native's `readCopilotSessionState`. */
    readHistory?: (sessionStateDir: string, sessionId: string) => Promise<CliConversationTurn[] | null>;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export function createCopilotCliSessionOps(options: CopilotCliSessionOpsOptions): CopilotCliSessionOps {
    const { store } = options;
    const index = new CopilotCliSessionIndex(options.sessionStateDir);
    const readHistory = options.readHistory ?? ((dir, id) => readCopilotSessionState<CliConversationTurn>(dir, id));
    const importsInFlight = new Map<string, Promise<{ chatId: string; created: boolean }>>();

    async function repoRoot(repoId: string): Promise<string> {
        const workspace = (await store.getWorkspaces()).find(w => w.id === repoId);
        if (!workspace) {throw new ConnectError(`no repo ${repoId}`, Code.NotFound);}
        return workspace.rootPath;
    }

    return {
        async list(repoId, opts = {}) {
            const root = await repoRoot(repoId);
            const realRoot = await fs.promises.realpath(root).catch(() => root);
            const [all, imported] = await Promise.all([index.list(), importedSessionChatIds(store, repoId)]);
            const query = opts.query?.trim().toLowerCase();
            const matching = all.filter(session => !imported.has(session.id)
                && (!opts.repoFolderOnly || isFolderWithin(session.realFolder, realRoot) || isFolderWithin(session.folder, root))
                && (!query || session.title.toLowerCase().includes(query) || session.folder.toLowerCase().includes(query)));
            const offset = Math.max(0, opts.offset ?? 0);
            const limit = Math.min(MAX_LIMIT, opts.limit && opts.limit > 0 ? opts.limit : DEFAULT_LIMIT);
            return { sessions: matching.slice(offset, offset + limit), total: matching.length };
        },

        import(repoId, sessionId) {
            if (!isSafeSessionId(sessionId)) {return Promise.reject(new ConnectError('invalid session id', Code.InvalidArgument));}
            const key = `${repoId}\u0000${sessionId}`;
            const pending = importsInFlight.get(key);
            if (pending) {return pending;}
            const run = (async () => {
                const root = await repoRoot(repoId);
                const existing = (await importedSessionChatIds(store, repoId)).get(sessionId);
                if (existing) {return { chatId: existing, created: false };}
                const conversation = await readHistory(index.sessionStateDir, sessionId);
                if (!conversation || conversation.length === 0) {
                    throw new ConnectError(`Copilot CLI session ${sessionId} has no readable history`, Code.NotFound);
                }
                const listed = (await index.list()).find(session => session.id === sessionId);
                const process = buildImportedCopilotChatProcess({
                    workspaceId: repoId,
                    workingDirectory: root,
                    sessionId,
                    title: listed?.title,
                    conversation,
                });
                await store.addProcess(process);
                // The user opened it to import it: not an unread completion.
                const seen = (store as { markManySeen?: (entries: Array<{ processId: string; seenAt: string }>) => void }).markManySeen;
                const endTime = process.endTime instanceof Date ? process.endTime : new Date(process.endTime ?? Date.now());
                try { seen?.call(store, [{ processId: process.id, seenAt: endTime.toISOString() }]); } catch { /* read state is best effort */ }
                return { chatId: process.id, created: true };
            })().finally(() => importsInFlight.delete(key));
            importsInFlight.set(key, run);
            return run;
        },
    };
}
