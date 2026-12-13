/**
 * Test helpers for git writes over `GitService.Run`: serve `/rpc` beside a
 * test REST router, and call Run over HTTP with the Connect JSON protocol.
 */

import type * as http from 'http';
import { fromJson, type JsonObject } from '@bufbuild/protobuf';
import { RunResponseSchema, type RunResponse } from '@plusplusoneplusplus/coc-api';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerGitService } from '../../../src/server/rpc/git-service';

export interface GitRpcDeps {
    store: ProcessStore;
    dataDir?: string;
    getWsServer?: () => { broadcastGitChanged(workspaceId: string, reason: string): void } | undefined;
}

/** A request listener that answers `/rpc/coc.v1.GitService/*` and hands the rest to `rest`. */
export function withGitRpc(
    rest: (req: http.IncomingMessage, res: http.ServerResponse) => void,
    deps: GitRpcDeps,
    getBaseUrl: () => string = () => 'http://127.0.0.1:0',
): (req: http.IncomingMessage, res: http.ServerResponse) => void {
    const rpc = createRpcHandler(router => registerGitService(router, { ...deps, getLocalBaseUrl: getBaseUrl }));
    return (req, res) => {
        if (!rpc(req, res)) {rest(req, res);}
    };
}

export interface GitRunReply {
    /** HTTP status: 200 for an answer; Connect's status for an error. */
    status: number;
    /** The answer, with every field present (false, '', 0, [] when unset). */
    run: RunResponse;
    /** The Connect error code and message when the call failed. */
    code?: string;
    message?: string;
}

/** POSTs one Run op (proto JSON, e.g. `{ stage: { paths: ['a.ts'] } }`) to a server. */
export async function gitRun(baseUrl: string, repoId: string, op: JsonObject): Promise<GitRunReply> {
    const res = await fetch(`${baseUrl}/rpc/coc.v1.GitService/Run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoId, ...op }),
    });
    const body = await res.json() as JsonObject;
    if (!res.ok) {
        return { status: res.status, run: fromJson(RunResponseSchema, {}), code: String(body.code ?? ''), message: String(body.message ?? '') };
    }
    return { status: res.status, run: fromJson(RunResponseSchema, body) };
}
