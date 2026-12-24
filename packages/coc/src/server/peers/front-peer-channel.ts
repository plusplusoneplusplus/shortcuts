/**
 * The server-to-server event channel when `coc-server` keeps it
 * (`COC_STORE_OWNER_PEER_CHANNEL=server`): the outbox, the links to peers
 * and `PeerService` are there (`rust/server/src/peer_links.rs` in
 * coc-native). Features use this class as they use {@link PeerChannel}; their
 * handlers still run here, as `coc-server` asks with the `peer-event` query.
 *
 * Nothing here falls back to the Node channel: when `coc-server` does not
 * answer, a call fails.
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
import type { PeerChannel, PeerHandler } from './peer-channel';
import { PeerHandlers, parsePeerJson, type ReceivedPeerEvent } from './peer-handlers';
import type { PeerRpcAnswer, PeerRpcCall, PeerRpcRunner } from './peer-rpc';

const STORE = 'peer_channel';

/** What features use of either channel. */
export type PeerLinksApi = Pick<PeerChannel, 'identity' | 'on' | 'onGivenUp' | 'send' | 'request' | 'share' | 'setPeers' | 'status' | 'close'>;

/** How long `status()` answers from what it last heard. */
const STATUS_FRESH_MS = 1_000;
/** Beyond a request's own time limit, for the trip to `coc-server`. */
const CALL_MARGIN_MS = 5_000;

type Channel = Pick<InternalChannelClient, 'call' | 'stream'>;

export class FrontPeerChannel implements PeerLinksApi {
    private readonly handlers = new PeerHandlers();
    /** Calls that change the channel, in the order they were made; `open` first. */
    private told: Promise<unknown> = Promise.resolve();
    private links: NativePeerLink[] = [];
    private askedAt = 0;
    private runCall: PeerRpcRunner | undefined;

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

    /** As {@link PeerChannel.send}; the id is made here so it can be returned at once. */
    public send(peer: string, type: string, payload: unknown, options: { coalesceKey?: string; id?: string } = {}): string {
        const id = options.id ?? randomUUID();
        const body = { peer, type, payloadJson: JSON.stringify(payload ?? null), coalesceKey: options.coalesceKey ?? '', id };
        this.tell('send', body).catch(error => {
            getServerLogger().child({ component: 'peer-channel' }).error({ err: error, peer, type, id }, 'coc-server did not queue a peer event');
        });
        return id;
    }

    /** As {@link PeerChannel.request}. */
    public async request<T = unknown>(peer: string, type: string, payload: unknown, timeoutMs = 30_000): Promise<T | undefined> {
        await this.told.catch(() => undefined);
        const body = { peer, type, payloadJson: JSON.stringify(payload ?? null), timeoutMs };
        const answer = await this.channel.call<{ result?: string | null; error?: string }>(STORE, 'request', body, timeoutMs + CALL_MARGIN_MS);
        if (typeof answer.error === 'string') {throw new Error(answer.error);}
        return (answer.result === null || answer.result === undefined ? undefined : parsePeerJson(answer.result)) as T | undefined;
    }

    /** As {@link PeerChannel.share}; `filePath` must be readable by `coc-server`, which copies it first. */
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
    public close(): void {}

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

    /** Runs the calls from other servers that `coc-server` checked and leaves to this process. */
    public answerCalls(run: PeerRpcRunner): void {
        this.runCall = run;
    }

    /** `peer-rpc`: one checked call from server `from`. */
    public async called(body: Record<string, unknown>): Promise<PeerRpcAnswer> {
        const call = body.call as PeerRpcCall | undefined;
        if (typeof body.from !== 'string' || !call || typeof call.path !== 'string' || typeof call.body !== 'string') {
            throw new Error('malformed rpc call');
        }
        if (!this.runCall) {throw new Error('this server is still starting');}
        return this.runCall(body.from, call);
    }

    /** `peer-given-up`: the events `coc-server` gave up delivering, as JSON text. */
    public async givenUp(events: string): Promise<void> {
        for (const event of JSON.parse(events) as NativeDeadPeerEvent[]) {await this.handlers.givenUp(event);}
    }
}

/** What `coc-server`'s peer channel asks of this server; nothing while Node keeps the channel. */
export function peerChannelFrontRegistration({ peerChannel }: { peerChannel: FrontPeerChannel | undefined }): FrontRegistration {
    if (!peerChannel) {return {};}
    return {
        queries: {
            /** Run the handler of a received event: `{result}` (JSON text or null) or `{failed}`. */
            'peer-event': body => peerChannel.received(body),
            /** Run a call from another server that `coc-server` checked: a `PeerRpcAnswer`. */
            'peer-rpc': body => peerChannel.called(body),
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
export function registerFrontPeerService(router: ConnectRouter, channel: Channel = internalChannel()): void {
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

