import { createClient, type Client, type Interceptor, type Transport } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-web';
import type { DescService } from '@bufbuild/protobuf';

/** Path prefix the CoC server mounts its Connect services under. */
export const RPC_PATH_PREFIX = '/rpc';

export interface CocTransportOptions {
    /** Server origin, for example `http://127.0.0.1:4000`. Omit in the browser for same-origin calls. */
    baseUrl?: string;
    /** Custom fetch (tests, non-browser runtimes). Defaults to the global fetch. */
    fetch?: typeof globalThis.fetch;
    interceptors?: Interceptor[];
}

/** Connect transport for a CoC server, using the JSON wire format so requests stay readable. */
export function createCocTransport(options: CocTransportOptions = {}): Transport {
    const origin = (options.baseUrl ?? '').replace(/\/+$/, '');
    return createConnectTransport({
        baseUrl: `${origin}${RPC_PATH_PREFIX}`,
        useBinaryFormat: false,
        fetch: options.fetch,
        interceptors: options.interceptors,
    });
}

/** Typed client for one CoC service. */
export function createCocClient<T extends DescService>(service: T, transport: Transport): Client<T> {
    return createClient(service, transport);
}
