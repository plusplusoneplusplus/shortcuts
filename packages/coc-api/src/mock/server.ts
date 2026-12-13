import * as http from 'http';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { RPC_PATH_PREFIX } from '../client';
import { createMockServices, type MockServiceOptions } from './mock-services';

export interface MockCocServerOptions extends MockServiceOptions {
    /** Port to listen on; 0 picks a free one. Default 4100. */
    port?: number;
    /** Default 127.0.0.1. */
    host?: string;
}

export interface MockCocServer {
    /** Origin to pass as `baseUrl`, for example `http://127.0.0.1:4100`. */
    url: string;
    store: ReturnType<typeof createMockServices>['store'];
    close(): Promise<void>;
}

/**
 * A CoC server that serves every /rpc service from in-memory fixtures. It
 * implements the same generated service interfaces as the real server, so it
 * stops compiling when a proto changes until it catches up.
 */
export async function startMockCocServer(options: MockCocServerOptions = {}): Promise<MockCocServer> {
    const { routes, store } = createMockServices(options);
    const adapter = connectNodeAdapter({ routes, requestPathPrefix: RPC_PATH_PREFIX });
    const server = http.createServer((req, res) => {
        // Any origin: the mock holds no real data, and simulators and dev pages call it cross-origin.
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin ?? '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] ?? '*');
        res.setHeader('Access-Control-Expose-Headers', 'Grpc-Status, Grpc-Message, Connect-Protocol-Version');
        if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
        if (!(req.url ?? '').startsWith(`${RPC_PATH_PREFIX}/`)) { res.writeHead(404); res.end(); return; }
        adapter(req, res);
    });
    const host = options.host ?? '127.0.0.1';
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(options.port ?? 4100, host, () => resolve());
    });
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : options.port;
    return {
        url: `http://${host}:${port}`,
        store,
        close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
    };
}
