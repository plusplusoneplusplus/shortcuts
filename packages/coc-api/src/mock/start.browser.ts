import type { MockCocServer, MockCocServerOptions } from './server';

/** Browser builds: the mock server needs Node's http, so it can't start here. */
export async function startMockCocServer(_options?: MockCocServerOptions): Promise<MockCocServer> {
    throw new Error('startMockCocServer runs only in Node');
}

export type { MockCocServer, MockCocServerOptions };
