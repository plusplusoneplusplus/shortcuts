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
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { RPC_PATH_PREFIX } from '@plusplusoneplusplus/coc-api';
import { applyCorsHeaders, getDefaultCorsPolicy, type CorsPolicy } from '../shared/cors';

export type RpcRoutes = (router: ConnectRouter) => void;

/** Request headers the Connect protocol sends besides Content-Type. */
const CONNECT_HEADERS = ['Connect-Protocol-Version', 'Connect-Timeout-Ms'];

/**
 * Returns a request listener that serves `/rpc/*` and reports whether it
 * handled the request, so the caller can fall through to the REST router.
 */
export function createRpcHandler(
    routes: RpcRoutes,
    corsPolicy: CorsPolicy = getDefaultCorsPolicy(),
): (req: http.IncomingMessage, res: http.ServerResponse) => boolean {
    const adapter = connectNodeAdapter({ routes, requestPathPrefix: RPC_PATH_PREFIX });
    const prefix = `${RPC_PATH_PREFIX}/`;
    const policy: CorsPolicy = { ...corsPolicy, headers: [...new Set([...corsPolicy.headers, ...CONNECT_HEADERS])] };
    return (req, res) => {
        if (!(req.url ?? '').startsWith(prefix)) {
            return false;
        }
        applyCorsHeaders(req, res, policy);
        if (req.method === 'OPTIONS') {
            res.writeHead(204);
            res.end();
            return true;
        }
        adapter(req, res);
        return true;
    };
}
