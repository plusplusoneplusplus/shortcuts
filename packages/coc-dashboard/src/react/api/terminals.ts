/**
 * Terminal sessions (list, kill, restart) over the ServerService RPC, aimed
 * at the same server (and through the same fetch) as the clone-aware
 * `CocClient` the caller holds. Terminal input and output stay on the
 * WebSocket. Answers keep the old REST shapes (`TerminalSession`).
 */

import { Code, ConnectError } from '@connectrpc/connect';
import { timestampMs } from '@bufbuild/protobuf/wkt';
import { ServerService, type Terminal } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { TerminalRestartResponse, TerminalSession } from '@plusplusoneplusplus/coc-shared/coc';
import { targetOf } from './notesGit';
import { createRpcClient } from './rpc';

/** True when the session (or its repo) no longer exists on the server. */
export function isTerminalNotFound(err: unknown): boolean {
    return err instanceof ConnectError && err.code === Code.NotFound;
}

export function toTerminalSession(t: Terminal): TerminalSession {
    return {
        id: t.id,
        workspaceId: t.repoId,
        status: t.status === 'exited' ? 'exited' : 'running',
        cols: t.cols,
        rows: t.rows,
        createdAt: t.createdAt ? timestampMs(t.createdAt) : 0,
        lastActivity: t.lastActivityAt ? timestampMs(t.lastActivityAt) : 0,
        pid: t.pid || null,
        ...(t.exitedAt ? { exitedAt: timestampMs(t.exitedAt) } : {}),
        ...(t.exitCode !== undefined ? { exitCode: t.exitCode } : {}),
        cwd: t.cwd,
        title: t.title,
    };
}

export function terminals(client: CocClient) {
    const rpc = createRpcClient(ServerService, targetOf(client));
    return {
        async list(workspaceId: string): Promise<TerminalSession[]> {
            return (await rpc.listTerminals({ repoId: workspaceId })).terminals.map(toTerminalSession);
        },
        async delete(workspaceId: string, sessionId: string): Promise<void> {
            await rpc.deleteTerminal({ repoId: workspaceId, id: sessionId });
        },
        async restart(workspaceId: string, sessionId: string): Promise<TerminalRestartResponse> {
            const res = await rpc.restartTerminal({ repoId: workspaceId, id: sessionId });
            if (!res.terminal) throw new Error('Terminal restart response did not include a session.');
            return { session: toTerminalSession(res.terminal), cwdFallback: !!res.notice, ...(res.notice ? { notice: res.notice } : {}) };
        },
    };
}
