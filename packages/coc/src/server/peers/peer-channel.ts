/**
 * This server's end of the server-to-server event channel. `coc-server` keeps
 * the outbox, the links to peers and `PeerService`
 * (`rust/server/src/peer_links.rs` in coc-native); the handlers that features
 * register run here, as it asks with the `peer-event` query.
 *
 * Features call `send(peer, type, payload)` to queue an event for another
 * server (named by its server identity), `request(peer, type, payload)` to
 * ask one and wait for the answer, and `on(type, handler)` to handle the
 * types they understand. They never pick a path: the channel delivers to a
 * peer it can dial and otherwise uses the stream that peer holds open here,
 * in both directions, so two servers paired both ways work the same.
 *
 * Queued events arrive at least once within 24 hours, in send order per
 * peer, and run once: a repeat is answered from the record of its first run
 * (rules proved in `coc_api_core::peer_delivery`). A crash after a handler
 * finished and before its record was saved runs it again, so a handler must
 * be safe to run twice for one event id.
 */
import { randomUUID } from 'crypto';
import { fromJsonString, toJsonString, type DescMessage, type MessageShape } from '@bufbuild/protobuf';
import { Code, ConnectError, type ConnectRouter } from '@connectrpc/connect';
import { codeFromString } from '@connectrpc/connect/protocol-connect';
import {
    PeerServiceAckRequestSchema, PeerServiceAckResponseSchema, PeerServiceAnswerRequestSchema, PeerServiceAnswerResponseSchema,
    PeerServiceDeliverRequestSchema, PeerServiceDeliverResponseSchema, PeerServiceFetchRequestSchema, PeerServiceFetchResponseSchema,
    PeerServicePutRequestSchema, PeerServicePutResponseSchema, PeerServiceStreamRequestSchema, PeerServiceStreamResponseSchema,
    PeerService, type PeerServiceStreamResponse,
} from '@plusplusoneplusplus/coc-api';
import { internalChannel, type InternalChannelClient, type NativeDeadPeerEvent, type NativePeer, type NativePeerLink } from '@plusplusoneplusplus/coc-native';

import type { FrontRegistration } from '../front-events';
import { getServerLogger } from '../logging/server-logger';
import { PeerHandlers, parsePeerJson, type ReceivedPeerEvent } from './peer-handlers';

const STORE = 'peer_channel';

/** How long `status()` answers from what it last heard. */
const STATUS_FRESH_MS = 1_000;
/** Beyond a request's own time limit, for the trip to `coc-server`. */
const CALL_MARGIN_MS = 5_000;

/** A received event as a handler sees it. */
export interface PeerEventIn<T = unknown> {
    id: string;
    type: string;
    payload: T;
    /** The sending server's identity. */
    from: string;
    createdAt: string;
    /**
     * The sender dialed this server (`PeerService.Deliver`), so it can reach
     * its API. False for a request sent back up a connection this server
     * opened.
     */
    dialedIn: boolean;
}

/**
 * What the handler of shared data gets as its payload: the sender's `meta`
 * and the received file, removed once the handler returns.
 */
export interface SharedData<M = unknown> {
    meta: M;
    path: string;
    size: number;
    sha256: string;
}

/** Handles one event type. A thrown error leaves the event to be sent again. */
export type PeerHandler<T = unknown> = (event: PeerEventIn<T>) => Promise<unknown> | unknown;

type Channel = Pick<InternalChannelClient, 'call' | 'stream'>;

export class PeerChannel {
    private readonly handlers = new PeerHandlers();
    /** Calls that change the channel, in the order they were made; `open` first. */
    private told: Promise<unknown> = Promise.resolve();
    private links: NativePeerLink[] = [];
    private askedAt = 0;

    public constructor(public readonly identity: string, private readonly dataDir: string, private readonly channel: Channel = internalChannel()) {}

    /** Has `coc-server` open the channel; everything else waits for it. */
    public open(): Promise<void> {
        return this.tell('open', { identity: this.identity, dataDir: this.dataDir }) as Promise<void>;
    }

    public on<T>(type: string, handler: PeerHandler<T>): void {
        this.handlers.on(type, handler);
    }

    public onGivenUp(type: string, listener: (event: NativeDeadPeerEvent) => Promise<void> | void): void {
        this.handlers.onGivenUp(type, listener);
    }

    /**
     * Queue `payload` as a `type` event for server `peer`; returns its id.
     * With `coalesceKey`, an undelivered event with the same key stands for
     * this one (use it for "something changed" signals). With `id`, sending
     * again with that id is the same event, run once by the peer: a handler
     * that sends on derives the id from its own event, so running it twice
     * sends once.
     */
    public async send(peer: string, type: string, payload: unknown, options: { coalesceKey?: string; id?: string } = {}): Promise<string> {
        const body = { peer, type, payloadJson: JSON.stringify(payload ?? null), coalesceKey: options.coalesceKey ?? '', id: options.id ?? randomUUID() };
        return await this.tell('send', body) as string;
    }

    /**
     * Ask `peer` and resolve with its handler's answer. Not queued. Goes
     * straight to a peer this server can dial; otherwise on the stream that
     * peer holds open here. Rejects at once when neither exists. A rejection
     * after a timeout or a transport failure means the request may or may
     * not have been handled; sending it again with the same `id` is answered
     * from the peer's record instead of running twice, except for read-only
     * RPC requests, which may run again.
     */
    public async request<T = unknown>(peer: string, type: string, payload: unknown, timeoutMs = 30_000): Promise<T | undefined> {
        await this.told.catch(() => undefined);
        const body = { peer, type, payloadJson: JSON.stringify(payload ?? null), timeoutMs };
        const answer = await this.channel.call<{ result?: string | null; error?: string }>(STORE, 'request', body, timeoutMs + CALL_MARGIN_MS);
        if (typeof answer.error === 'string') {throw new Error(answer.error);}
        return (answer.result === null || answer.result === undefined ? undefined : parsePeerJson(answer.result)) as T | undefined;
    }

    /**
     * Share the file at `filePath` with `peer` as data of `type` (events carry
     * at most 256 KB). `coc-server` copies the file first, so it must be able to read it. On the peer, the handler for
     * `type` runs once with a {@link SharedData} payload when all of it is
     * there and its hash checks out. Returns the data's id.
     */
    public async share(peer: string, filePath: string, type: string, meta: unknown = null): Promise<string> {
        return await this.tell('share', { peer, path: filePath, type, metaJson: JSON.stringify(meta ?? null) }) as string;
    }

    public setPeers(peers: NativePeer[]): void {
        this.tell('set-peers', { peers }).catch(error => {
            getServerLogger().child({ component: 'peer-channel' }).error({ err: error }, 'coc-server did not take the peers to dial');
        });
    }

    /** The links as last heard; asks again when that is over a second old. */
    public status(): NativePeerLink[] {
        const now = Date.now();
        if (now - this.askedAt >= STATUS_FRESH_MS) {
            this.askedAt = now;
            this.told.catch(() => undefined)
                .then(() => this.channel.call<NativePeerLink[]>(STORE, 'status'))
                .then(links => { this.links = links; })
                .catch(error => { getServerLogger().child({ component: 'peer-channel' }).warn({ error: (error as Error).message }, 'coc-server did not say how the peer links are'); });
        }
        return [...this.links];
    }

    /** Events given up on, oldest first. */
    public dead(limit = 50): Promise<NativeDeadPeerEvent[]> {
        return this.channel.call<NativeDeadPeerEvent[]>(STORE, 'dead', { limit });
    }

    /** `coc-server` closes the channel when it stops. */
    public async close(): Promise<void> { await this.told; }

    private tell(op: string, body: object): Promise<unknown> {
        const answer = this.told.catch(() => undefined).then(() => this.channel.call(STORE, op, body));
        this.told = answer.catch(() => undefined);
        return answer;
    }

    /** `peer-event`: run a received event's handler. */
    public async received(body: Record<string, unknown>): Promise<{ result: string | null } | { failed: string } | undefined> {
        const event = body.event as ReceivedPeerEvent | undefined;
        if (typeof body.sender !== 'string' || !event || typeof event.type !== 'string' || typeof event.id !== 'string') {return undefined;}
        try {
            return { result: await this.handlers.dispatch(body.sender, event, body.dialedIn === true) ?? null };
        } catch (error) {
            return { failed: (error instanceof Error ? error.message : String(error)) || 'the handler failed' };
        }
    }

    /** `peer-given-up`: the events `coc-server` gave up delivering, as JSON text. */
    public async givenUp(events: string): Promise<void> {
        for (const event of JSON.parse(events) as NativeDeadPeerEvent[]) {await this.handlers.givenUp(event);}
    }
}

/** What `coc-server`'s peer channel asks of this server. */
export function peerChannelFrontRegistration({ peerChannel }: { peerChannel: PeerChannel }): FrontRegistration {
    return {
        queries: {
            /** Run the handler of a received event: `{result}` (JSON text or null) or `{failed}`. */
            'peer-event': body => peerChannel.received(body),
        },
        events: {
            'peer-given-up': { fields: ['events'], handle: ({ events }) => peerChannel.givenUp(events) },
        },
    };
}

type Refused = { error: { code: string; message: string } };

function refusal(answer: Refused): ConnectError {
    return new ConnectError(answer.error.message, codeFromString(answer.error.code) ?? Code.Internal);
}

/**
 * `PeerService` for callers `coc-server` hands to this process (any but a
 * plain loopback caller, after this process judged who may call): each call
 * goes on to `coc-server`, which keeps the channel.
 */
export function registerPeerService(router: ConnectRouter, channel: Channel = internalChannel()): void {
    async function unary<I extends DescMessage, O extends DescMessage>(method: string, input: I, output: O, req: MessageShape<I>): Promise<MessageShape<O>> {
        const body = { method, request: toJsonString(input, req) };
        const answer = await channel.call<{ response: string } | Refused>(STORE, 'rpc', body).catch(() => {
            throw new ConnectError('coc-server did not answer for the event channel', Code.Unavailable);
        });
        if ('error' in answer) {throw refusal(answer);}
        return fromJsonString(output, answer.response, { ignoreUnknownFields: true });
    }
    router.service(PeerService, {
        deliver: req => unary('Deliver', PeerServiceDeliverRequestSchema, PeerServiceDeliverResponseSchema, req),
        ack: req => unary('Ack', PeerServiceAckRequestSchema, PeerServiceAckResponseSchema, req),
        answer: req => unary('Answer', PeerServiceAnswerRequestSchema, PeerServiceAnswerResponseSchema, req),
        fetch: req => unary('Fetch', PeerServiceFetchRequestSchema, PeerServiceFetchResponseSchema, req),
        put: req => unary('Put', PeerServicePutRequestSchema, PeerServicePutResponseSchema, req),
        stream: async function* (req, context): AsyncGenerator<PeerServiceStreamResponse> {
            const lines: PeerServiceStreamResponse[] = [];
            let failure: ConnectError | undefined;
            let ended = false;
            let wake: (() => void) | undefined;
            const body = { request: toJsonString(PeerServiceStreamRequestSchema, req) };
            channel.stream(STORE, 'rpc-stream', body, line => {
                const item = line as { message: string } | Refused;
                if ('error' in item) {failure = refusal(item);}
                else {lines.push(fromJsonString(PeerServiceStreamResponseSchema, item.message, { ignoreUnknownFields: true }));}
                wake?.();
            }, context.signal).catch(() => {
                failure ??= new ConnectError('coc-server did not keep the event stream open', Code.Unavailable);
            }).finally(() => { ended = true; wake?.(); });
            while (!ended || lines.length > 0) {
                if (lines.length === 0) {await new Promise<void>(resolve => { wake = resolve; });}
                wake = undefined;
                yield* lines.splice(0);
            }
            if (failure && !context.signal.aborted) {throw failure;}
        },
    });
}

