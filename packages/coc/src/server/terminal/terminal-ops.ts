/**
 * Terminal session management, served over ServerService (ListTerminals,
 * DeleteTerminal, RestartTerminal in rpc/server-service.ts). Terminal input
 * and output stay on the /ws WebSocket (terminal-ws-server.ts).
 *
 * The `getTerminalSessionManager` getter is used (instead of a direct
 * reference) because terminal infrastructure is created after the routes,
 * following the same forward-declaration pattern as `getWsServer`.
 */

import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { TerminalSessionManager } from './terminal-session-manager';
import { toSessionInfo, TerminalSessionRunningError } from './terminal-session-manager';
import type { TerminalSessionInfo } from './types';

export class TerminalOpError extends Error {
    constructor(readonly kind: 'not-found' | 'running', message: string) {
        super(message);
    }
}

export interface TerminalRestart {
    session: TerminalSessionInfo;
    /** Set when the recorded directory was gone and the repo root was used. */
    notice?: string;
}

export interface TerminalOps {
    /** Every session of the repo, live and exited; none while terminals are off. */
    list(repoId: string): Promise<TerminalSessionInfo[]>;
    delete(repoId: string, sessionId: string): Promise<void>;
    restart(repoId: string, sessionId: string): Promise<TerminalRestart>;
}

export function createTerminalOps(
    store: ProcessStore,
    getTerminalSessionManager: () => TerminalSessionManager | undefined,
): TerminalOps {
    const manager = (): TerminalSessionManager => {
        const mgr = getTerminalSessionManager();
        if (!mgr) throw new TerminalOpError('not-found', 'Terminal session not found');
        return mgr;
    };
    const workspace = async (repoId: string) => {
        const ws = (await store.getWorkspaces()).find(w => w.id === repoId);
        if (!ws) throw new TerminalOpError('not-found', `Repo ${repoId} not found`);
        return ws;
    };
    return {
        async list(repoId) {
            const mgr = getTerminalSessionManager();
            if (!mgr) return [];
            const ws = await workspace(repoId);
            return mgr.getSessionsByWorkspace(ws.id).map(s => toSessionInfo(s));
        },
        async delete(repoId, sessionId) {
            const mgr = manager();
            await workspace(repoId);
            if (!mgr.destroySession(sessionId)) throw new TerminalOpError('not-found', 'Terminal session not found');
        },
        async restart(repoId, sessionId) {
            const mgr = manager();
            const ws = await workspace(repoId);
            mgr.hydrateWorkspace(ws.id);
            const existing = mgr.getSession(sessionId);
            if (!existing || existing.workspaceId !== ws.id) throw new TerminalOpError('not-found', 'Terminal session not found');
            try {
                const { session, cwdFallback } = mgr.restartSession(sessionId, ws.rootPath);
                return {
                    session: toSessionInfo(session),
                    ...(cwdFallback ? { notice: `Previous directory is gone; started in ${ws.rootPath} instead.` } : {}),
                };
            } catch (err) {
                if (err instanceof TerminalSessionRunningError) throw new TerminalOpError('running', err.message);
                throw err;
            }
        },
    };
}
