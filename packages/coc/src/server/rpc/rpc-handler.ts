/**
 * Connect RPC endpoint for the generated CoC API (`@plusplusoneplusplus/coc-api`).
 *
 * Every service lives under `/rpc/<package>.<Service>/<Method>` and speaks the
 * Connect protocol (JSON or binary over HTTP POST, plus server streaming).
 * CORS follows the REST router's policy, so a dashboard on another loopback
 * port (a forwarded remote server) can call it too.
 */

import type * as http from 'http';
import type { ConnectRouter } from '@connectrpc/connect';
import { Code, ConnectError, type Interceptor } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { RPC_PATH_PREFIX } from '@plusplusoneplusplus/coc-api';
import { isArtifactsFolderMissing } from '@plusplusoneplusplus/coc-native';
import { applyCorsHeaders, getDefaultCorsPolicy, type CorsPolicy } from '../shared/cors';
import { getServerLogger } from '../logging/server-logger';
import { endPhases, phaseSummary, runWithPhases, type RequestPhases } from '../logging/request-phases';

/** A call that needs artifacts whose folder is gone says so, instead of failing as an internal error. */
const artifactsFolderErrors: Interceptor = next => async req => {
    try {
        return await next(req);
    } catch (error) {
        if (isArtifactsFolderMissing(error)) {throw new ConnectError(error.message, Code.FailedPrecondition);}
        throw error;
    }
};

/** A unary call answers only once what it changed is stored. */
function afterStored(stored: () => Promise<void>): Interceptor {
    return next => async req => {
        const answer = await next(req);
        if (!answer.stream) {await stored().catch((error: Error) => { throw new ConnectError(error.message, Code.Internal); });}
        return answer;
    };
}

export type RpcRoutes = (router: ConnectRouter) => void;

/** Unary calls at or over this are logged as slow, like the REST router's. */
export const SLOW_RPC_MS = 500;

/**
 * Logs a finished unary call that took {@link SLOW_RPC_MS} or more. Streams
 * (Watch*, whose content type is `application/connect+...`) stay open by
 * design, so they are never slow.
 */
function logSlowCall(req: http.IncomingMessage, res: http.ServerResponse, startTime: number, phases?: RequestPhases): void {
    const durationMs = Date.now() - startTime;
    const type = String(res.getHeader('content-type') ?? req.headers['content-type'] ?? '');
    if (durationMs < SLOW_RPC_MS || type.startsWith('application/connect+')) {return;}
    const path = (req.url ?? '').split('?')[0];
    getServerLogger().warn({ method: req.method, path, status: res.statusCode, durationMs, ...(phases ? phaseSummary(phases, durationMs) : {}) }, 'slow request');
}

/** Request headers the Connect protocol sends besides Content-Type. */
const CONNECT_HEADERS = ['Connect-Protocol-Version', 'Connect-Timeout-Ms', 'Connect-Accept-Encoding', 'Connect-Content-Encoding'];

/**
 * Returns a request listener that serves `/rpc/*` and reports whether it
 * handled the request, so the caller can fall through to the REST router.
 * `stored`, when changes are stored elsewhere, resolves once they are.
 */
export function createRpcHandler(
    routes: RpcRoutes,
    corsPolicy: CorsPolicy = getDefaultCorsPolicy(),
    stored?: () => Promise<void>,
): RpcHandler {
    let registered: ConnectRouter | undefined;
    const adapter = connectNodeAdapter({ routes: router => { registered = router; routes(router); }, requestPathPrefix: RPC_PATH_PREFIX, interceptors: [artifactsFolderErrors, ...(stored ? [afterStored(stored)] : [])] });
    const prefix = `${RPC_PATH_PREFIX}/`;
    const policy: CorsPolicy = { ...corsPolicy, headers: [...new Set([...corsPolicy.headers, ...CONNECT_HEADERS])] };
    const handle = (req: http.IncomingMessage, res: http.ServerResponse): boolean => {
        if (!(req.url ?? '').startsWith(prefix)) {
            return false;
        }
        applyCorsHeaders(req, res, policy);
        if (req.method === 'OPTIONS') {
            res.writeHead(204);
            res.end();
            return true;
        }
        const startTime = Date.now();
        // Each call gets its own phase timings (SQLite, sync fs, stalls) for the slow-request log.
        runWithPhases(phases => {
            const end = () => endPhases(phases);
            res.once('close', end);
            res.on('finish', () => { end(); logSlowCall(req, res, startTime, phases); });
            adapter(req, res);
        });
        return true;
    };
    return Object.assign(handle, { router: () => registered });
}

/** Serves `/rpc/*` (see {@link createRpcHandler}); `router()` is the router its services are on. */
export type RpcHandler = ((req: http.IncomingMessage, res: http.ServerResponse) => boolean) & { router(): ConnectRouter | undefined };
