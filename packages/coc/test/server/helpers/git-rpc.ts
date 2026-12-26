/**
 * Test helpers for git writes over `GitService.Run`: serve `/rpc` beside a
 * test REST router, and call Run over HTTP with the Connect JSON protocol.
 */

import * as http from 'http';
import { fromJson, type JsonObject } from '@bufbuild/protobuf';
import { RunResponseSchema, type RunResponse } from '@plusplusoneplusplus/coc-api';
import { gitServer, type GitServerDeps } from './git-server';

/** A request listener that lets coc-server answer `/rpc/coc.v1.GitService/*` and hands the rest to `rest`. */
export function withGitRpc(
    rest: (req: http.IncomingMessage, res: http.ServerResponse) => void,
    deps: GitServerDeps,
): (req: http.IncomingMessage, res: http.ServerResponse) => void {
    return (req, res) => {
        if (!req.url?.startsWith('/rpc/coc.v1.GitService/')) {return rest(req, res);}
        void gitServer(deps).then(({ url }) => {
            const { host: _, ...headers } = req.headers;
            const passed = http.request(url + req.url, { method: req.method, headers }, answer => {
                res.writeHead(answer.statusCode ?? 502, answer.headers);
                answer.pipe(res);
            });
            passed.on('error', error => { res.destroy(error); });
            // A client that goes away stops the call.
            res.on('close', () => { passed.destroy(); });
            req.pipe(passed);
        }, (error: Error) => { res.destroy(error); });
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
