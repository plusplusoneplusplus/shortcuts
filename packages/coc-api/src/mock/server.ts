import * as http from 'http';
import { connectNodeAdapter } from '@connectrpc/connect-node';
import { RPC_PATH_PREFIX } from '../client';
import { typescriptMockCore, type MockApiCore } from './mock-core';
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
    const { routes, store } = createMockServices({ ...options, core: options.core ?? await nativeMockCore() });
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

/** The coc-native exports the mock uses, typed here so this package builds without coc-native's types. */
interface NativeCoreModule {
    moveProjectToFront: MockApiCore['moveProjectToFront'];
    moveProjectToPlace: MockApiCore['moveProjectToPlace'];
    routeFollowUp: MockApiCore['routeFollowUp'];
    createChangeScopes: MockApiCore['changeCursor']['scopes'];
    changedFeedTopics: MockApiCore['changeCursor']['changedTopics'];
    nativeSandboxCapacityRules: { admit: MockApiCore['sandboxAdmission'] };
    pageOffset: MockApiCore['pageOffset'];
    pageWindow: MockApiCore['pageWindow'];
    nativeApiCoreStatus(): { loaded: boolean; reason?: string };
}

let nativeCore: Promise<MockApiCore> | undefined;

/**
 * The Verus-proved decisions from coc-native (`coc-api-core`), the ones the
 * real server runs. A checkout with only `npm ci` (no built addon, as the iOS
 * app's live tests use) gets the TypeScript reference instead, said once on
 * stderr.
 */
export function nativeMockCore(): Promise<MockApiCore> {
    nativeCore ??= (async () => {
        const specifier: string = '@plusplusoneplusplus/coc-native';
        try {
            const native = await import(specifier) as NativeCoreModule;
            const status = native.nativeApiCoreStatus();
            if (!status.loaded) {throw new Error(status.reason ?? 'not loaded');}
            return {
                moveProjectToFront: native.moveProjectToFront,
                moveProjectToPlace: native.moveProjectToPlace,
                routeFollowUp: native.routeFollowUp,
                changeCursor: { scopes: native.createChangeScopes, changedTopics: native.changedFeedTopics },
                sandboxAdmission: native.nativeSandboxCapacityRules.admit,
                pageOffset: native.pageOffset,
                pageWindow: native.pageWindow,
            };
        } catch (error) {
            const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
            process.stderr.write(`[coc-api mock] coc-native API core unavailable (${reason}); using the TypeScript reference rules\n`);
            return typescriptMockCore;
        }
    })();
    return nativeCore;
}
