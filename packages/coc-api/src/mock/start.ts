import type { MockCocServer, MockCocServerOptions } from './server';

/**
 * Starts the mock CoC server (Node only), for tests and tools that check a
 * client or a server implementation against it in process. The server module
 * loads on the first call, so browser bundles of this package's index never
 * pull in Node's http or the Connect Node adapter.
 */
export async function startMockCocServer(options?: MockCocServerOptions): Promise<MockCocServer> {
    const server = await import('./server');
    return server.startMockCocServer(options);
}

export type { MockCocServer, MockCocServerOptions };
