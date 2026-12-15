/**
 * An http request listener that serves only ProjectService (for suites that
 * used to mount the workspace registry REST routes on a bare router).
 */
import type * as http from 'http';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerProjectService, type ProjectServiceDeps } from '../../../src/server/rpc/project-service';

export function projectRpcListener(deps: ProjectServiceDeps): http.RequestListener {
    const handleRpc = createRpcHandler(router => { registerProjectService(router, deps); });
    return (req, res) => {
        if (!handleRpc(req, res)) {
            res.writeHead(404);
            res.end();
        }
    };
}
