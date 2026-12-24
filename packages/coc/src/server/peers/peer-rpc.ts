/**
 * `rpc.call`: one Connect call to another CoC server, carried by the event
 * channel instead of its own HTTP request.
 *
 * {@link peerTransport} is a Connect transport addressed by server identity,
 * so any generated client (ChatService, SandboxService, ...) talks to a peer
 * the same way it talks over HTTP, and the channel picks the way there.
 * Addressing by identity also means the call can't land on another server
 * that took over the same URL.
 *
 * The receiving server runs the call in process against its own router.
 * It serves only the calls in {@link PEER_RPC_METHODS}, and only from a
 * server that dialed it (`dialedIn`): those can already reach its HTTP API.
 * A server this one dials could send a request back up the connection, and
 * that never reaches its API.
 */

import { Code, ConnectError, type ConnectRouter, type Transport } from '@connectrpc/connect';
import { createUniversalHandlerClient } from '@connectrpc/connect/protocol';
import { createTransport } from '@connectrpc/connect/protocol-connect';
import type { PeerChannel } from './peer-channel';

export const PEER_RPC = 'rpc.call';

/** How a server refuses a call that is not in its {@link PEER_RPC_METHODS}. */
const REFUSED = 'cannot be called from another server';

/** Longest a call may take when the client sets no deadline. */
export const PEER_RPC_TIMEOUT_MS = 30_000;

/** The calls one server may make on another over the channel. */
export const PEER_RPC_METHODS: ReadonlySet<string> = new Set([
    '/coc.v1.AutomationService/CreateAutomation',
    '/coc.v1.ChatService/CreateChat',
    '/coc.v1.ChatService/GetChat',
    '/coc.v1.ChatService/ListChats',
    '/coc.v1.ChatService/ListMessages',
    '/coc.v1.ChatService/SearchChats',
    '/coc.v1.ChatService/SendMessage',
    '/coc.v1.ChatService/StopChat',
    '/coc.v1.ExtensionService/GetExtension',
    '/coc.v1.ExtensionService/ListExtensions',
    '/coc.v1.FileService/GetFile',
    '/coc.v1.FileService/ListFiles',
    '/coc.v1.ProjectService/GetProject',
    '/coc.v1.ProjectService/ListRepos',
    '/coc.v1.SandboxService/GetSandbox',
    '/coc.v1.SandboxService/GetSandboxCapacity',
    '/coc.v1.SandboxService/ListSandboxes',
    '/coc.v1.SandboxService/DeleteSandbox',
    '/coc.v1.SandboxService/UpdateSandbox',
    '/coc.v1.ServerService/GetServer',
]);

/** Whether a FileService call reads the artifacts root only (a chat's artifact and canvas records). */
const artifactsOnly = (body: Record<string, unknown>) =>
    (body.root as { kind?: unknown } | undefined)?.kind === 'ROOT_KIND_ARTIFACTS';

/**
 * Calls allowed only with some bodies: another server may launch Ralph
 * (`ralph`) through CreateAutomation, but not add schedules or other
 * automations, may read a chat's artifacts through FileService, but no
 * other files, and may put a sandbox away, but not change it otherwise. The
 * body must be JSON so it can be checked.
 */
const BODY_RULES: ReadonlyMap<string, (body: Record<string, unknown>) => boolean> = new Map([
    ['/coc.v1.AutomationService/CreateAutomation', body => Object.keys(body).length === 1 && typeof body.ralph === 'object' && body.ralph !== null],
    ['/coc.v1.FileService/GetFile', artifactsOnly],
    ['/coc.v1.FileService/ListFiles', artifactsOnly],
    ['/coc.v1.SandboxService/UpdateSandbox', body => body.updateMask === 'state'
        && (body.sandbox as { state?: unknown } | undefined)?.state === 'SANDBOX_STATE_PARKED'],
]);

function bodyAllowed(call: PeerRpcCall): boolean {
    const rule = BODY_RULES.get(call.path);
    if (!rule) {return true;}
    if (!/json/.test(call.header?.['content-type'] ?? '')) {return false;}
    try {
        const body: unknown = JSON.parse(Buffer.from(call.body, 'base64').toString('utf8'));
        return typeof body === 'object' && body !== null && !Array.isArray(body) && rule(body as Record<string, unknown>);
    } catch {
        return false;
    }
}

/** Request headers carried along (the rest are the transport's own). */
const HEADERS = ['content-type', 'connect-protocol-version', 'connect-timeout-ms'];

export interface PeerRpcCall {
    path: string;
    header: Record<string, string>;
    /** The request body, base64. */
    body: string;
}

export interface PeerRpcAnswer {
    status: number;
    header: Record<string, string>;
    trailer: Record<string, string>;
    body: string;
}

async function collect(body: AsyncIterable<Uint8Array> | undefined): Promise<Buffer> {
    const parts: Uint8Array[] = [];
    if (body) {for await (const part of body) {parts.push(part);}}
    return Buffer.concat(parts);
}

function headerObject(headers: Headers, only?: string[]): Record<string, string> {
    const out: Record<string, string> = {};
    headers.forEach((value, key) => { if (!only || only.includes(key)) {out[key] = value;} });
    return out;
}

async function* once(bytes: Uint8Array): AsyncIterable<Uint8Array> {
    yield bytes;
}

/**
 * A channel failure as a Connect error: a request that got no answer in time
 * may or may not have run (`DeadlineExceeded`); one the other server does not
 * take yet needs an update there; anything else is `Unavailable`.
 */
function channelError(error: unknown, label: string): ConnectError {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes(REFUSED)) {return new ConnectError(olderServer(label), Code.Unimplemented, undefined, undefined, error);}
    return new ConnectError(message, /no answer in time/.test(message) ? Code.DeadlineExceeded : Code.Unavailable, undefined, undefined, error);
}

/** A Connect transport to server `peer` over `channel`. */
export function peerTransport(channel: Pick<PeerChannel, 'request'>, peer: string, timeoutMs = PEER_RPC_TIMEOUT_MS, label = `server ${peer}`): Transport {
    const transport = connectTransport(channel, peer, timeoutMs, label);
    return {
        // An answer that came back but can't be read says nothing of whether the call ran.
        unary: (...args) => transport.unary(...args).catch(error => {
            if (error instanceof ConnectError && !error.isWireError && error.code === Code.InvalidArgument) {
                throw new ConnectError(error.rawMessage, Code.DataLoss, undefined, undefined, error);
            }
            throw error;
        }),
        stream: (...args) => transport.stream(...args),
    };
}

function connectTransport(channel: Pick<PeerChannel, 'request'>, peer: string, timeoutMs: number, label: string): Transport {
    return createTransport({
        baseUrl: 'https://peer',
        useBinaryFormat: false,
        interceptors: [],
        acceptCompression: [],
        sendCompression: null,
        compressMinBytes: Number.MAX_SAFE_INTEGER,
        readMaxBytes: Number.MAX_SAFE_INTEGER,
        writeMaxBytes: Number.MAX_SAFE_INTEGER,
        httpClient: async request => {
            const call: PeerRpcCall = {
                path: new URL(request.url).pathname,
                header: headerObject(request.header, HEADERS),
                body: (await collect(request.body)).toString('base64'),
            };
            const asked = Number(request.header.get('connect-timeout-ms'));
            const limit = request.deadline
                ? Math.max(1, request.deadline.getTime() - Date.now())
                : asked > 0 ? asked : timeoutMs;
            request.signal?.throwIfAborted();
            const answer = await channel.request<PeerRpcAnswer>(peer, PEER_RPC, call, limit).catch(error => { throw channelError(error, label); });
            if (!answer) {
                throw new ConnectError(olderServer(label), Code.Unimplemented);
            }
            return {
                status: answer.status,
                header: new Headers(answer.header),
                trailer: new Headers(answer.trailer),
                body: once(Buffer.from(answer.body, 'base64')),
            };
        },
    });
}

/** Runs one checked call against this server's own API. */
export type PeerRpcRunner = (from: string, call: PeerRpcCall) => Promise<PeerRpcAnswer>;

/** A {@link PeerRpcRunner} on `router`, once the server has one. */
export function peerRpcRunner(router: () => ConnectRouter | undefined): PeerRpcRunner {
    let client: ReturnType<typeof createUniversalHandlerClient> | undefined;
    return async (from, call) => {
        if (!client) {
            const routes = router();
            if (!routes) {throw new Error('this server is still starting');}
            client = createUniversalHandlerClient(routes.handlers);
        }
        const header = new Headers(Object.entries(call.header ?? {}).filter(([key]) => HEADERS.includes(key.toLowerCase())));
        header.set('x-coc-peer', from);
        const response = await client({
            url: `https://peer${call.path}`,
            method: 'POST',
            header,
            body: once(Buffer.from(call.body, 'base64')),
            signal: AbortSignal.timeout(PEER_RPC_TIMEOUT_MS * 4),
        });
        const body = await collect(response.body);
        return {
            status: response.status,
            header: headerObject(response.header),
            trailer: headerObject(response.trailer),
            body: body.toString('base64'),
        } satisfies PeerRpcAnswer;
    };
}

/**
 * Serve `rpc.call` from this server's own router while Node keeps the
 * channel. With `COC_STORE_OWNER_PEER_CHANNEL=server`, `coc-server` checks
 * each call by the same rules (`rust/server/src/peer_rpc.rs`: change both)
 * and runs it with its own handler or, through `peer-rpc`, a {@link PeerRpcRunner}.
 */
export function registerPeerRpc(channel: Pick<PeerChannel, 'on'>, router: () => ConnectRouter | undefined): void {
    const run = peerRpcRunner(router);
    channel.on<PeerRpcCall>(PEER_RPC, async event => {
        const call = event.payload;
        if (!call || typeof call.path !== 'string' || typeof call.body !== 'string') {throw new Error('malformed rpc call');}
        if (!event.dialedIn) {
            throw new Error(`server ${event.from} is connected to by this server and may not call it back`);
        }
        if (!PEER_RPC_METHODS.has(call.path) || !bodyAllowed(call)) {
            throw new Error(`${call.path} ${REFUSED}`);
        }
        return run(event.from, call);
    });
}

/** What a call to a server without `rpc.call` (an older CoC, which drops the request unhandled) fails with. */
export function olderServer(label: string): string {
    return `${label} runs an older CoC that cannot take calls from this server. Update CoC on ${label}.`;
}

/** A Connect call's refusal, with the HTTP status its JSON answer came with. */
export class PeerRpcRejected extends Error {
    public constructor(message: string, public readonly status: number, public readonly code?: string) {
        super(message);
    }
}

/**
 * One Connect call in its JSON form (`path` like
 * `/coc.v1.ExtensionService/GetExtension`) on server `peer`; resolves with
 * the answer's JSON and throws {@link PeerRpcRejected} for a refusal.
 */
export async function peerRequestJson(channel: Pick<PeerChannel, 'request'>, peer: string, path: string, body: unknown, timeoutMs: number, label = `server ${peer}`): Promise<any> {
    const call: PeerRpcCall = {
        path,
        header: { 'content-type': 'application/json', 'connect-protocol-version': '1', 'connect-timeout-ms': String(timeoutMs) },
        body: Buffer.from(JSON.stringify(body ?? {})).toString('base64'),
    };
    const answer = await channel.request<PeerRpcAnswer>(peer, PEER_RPC, call, timeoutMs).catch(error => { throw channelError(error, label); });
    if (!answer) {throw new ConnectError(olderServer(label), Code.Unimplemented);}
    const text = Buffer.from(answer.body, 'base64').toString('utf8');
    let json: any;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    if (answer.status < 200 || answer.status >= 300) {
        throw new PeerRpcRejected(typeof json?.message === 'string' && json.message ? json.message : `HTTP ${answer.status}`,
            answer.status, typeof json?.code === 'string' ? json.code : undefined);
    }
    return json;
}
