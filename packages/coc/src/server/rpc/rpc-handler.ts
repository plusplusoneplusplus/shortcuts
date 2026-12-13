/**
 * Connect RPC endpoint for the generated CoC API (`@plusplusoneplusplus/coc-api`).
 *
 * Every service lives under `/rpc/<package>.<Service>/<Method>` and speaks the
 * Connect protocol (JSON or binary over HTTP POST, plus server streaming).
 */

import type * as http from 'http';
import type { ConnectRouter } from '@connectrpc/connect';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { RPC_PATH_PREFIX } from '@plusplusoneplusplus/coc-api';

export type RpcRoutes = (router: ConnectRouter) => void;

/**
 * Returns a request listener that serves `/rpc/*` and reports whether it
 * handled the request, so the caller can fall through to the REST router.
 */
export function createRpcHandler(routes: RpcRoutes): (req: http.IncomingMessage, res: http.ServerResponse) => boolean {
    const adapter = connectNodeAdapter({ routes, requestPathPrefix: RPC_PATH_PREFIX });
    const prefix = `${RPC_PATH_PREFIX}/`;
    return (req, res) => {
        if (!(req.url ?? '').startsWith(prefix)) {
            return false;
        }
        adapter(req, res);
        return true;
    };
}
