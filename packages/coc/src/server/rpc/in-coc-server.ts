/**
 * Services whose code is only in coc-server. Its front answers their calls
 * itself; one that reaches this server all the same (from a phone or another
 * computer, whose gate is here, over gRPC, or from another CoC server) is
 * passed on over the internal channel (`rust/server/src/relayed_calls.rs`).
 */
import { fromJsonString, toJsonString, type DescMethodUnary, type DescService, type JsonValue, type MessageInitShape, type MessageShape } from '@bufbuild/protobuf';
import { Code, ConnectError, type ConnectRouter, type HandlerContext, type ServiceImpl } from '@connectrpc/connect';
import { errorFromJson } from '@connectrpc/connect/protocol-connect';
import { internalChannel, InternalChannelError } from '@plusplusoneplusplus/coc-native';
import { EventService, type WatchRequest, type WatchResponse } from '@plusplusoneplusplus/coc-api';
import { needsRustServer } from '../shared/needs-rust-server';

/** Longer than coc-server lets any call run: it ends them, not this server. */
const TIMEOUT_MS = 30 * 60_000;

type Answer = { message: string } | { error: string; headers: Record<string, string> };

function asConnectError(err: unknown): unknown {
    if (!(err instanceof InternalChannelError)) {return err;}
    return new ConnectError(err.message, err.code === 'unavailable' ? Code.Unavailable : err.code === 'not_found' ? Code.Unimplemented : Code.Internal);
}

async function call(method: DescMethodUnary, request: Parameters<typeof toJsonString>[1]): Promise<unknown> {
    const name = `${method.parent.typeName}/${method.name}`;
    let answer: Answer;
    try {
        answer = await internalChannel().call<Answer>('rpc', 'call', { method: name, message: toJsonString(method.input, request) }, TIMEOUT_MS);
    } catch (err) {
        throw asConnectError(err);
    }
    if ('error' in answer) {
        const error = errorFromJson(JSON.parse(answer.error) as JsonValue, undefined, new ConnectError(answer.error, Code.Internal));
        // An error made here: the headers of one read off the wire are not sent on.
        const own = new ConnectError(error.rawMessage, error.code, answer.headers);
        own.details = error.details;
        throw own;
    }
    return fromJsonString(method.output, answer.message);
}

/** `EventService.Watch` as coc-server answers it, heartbeats and its end included. */
export async function* watchInCocServer(request: WatchRequest, signal: AbortSignal): AsyncGenerator<WatchResponse> {
    if (!internalChannel().configured) {throw needsRustServer('Live updates need');}
    const { input, output } = EventService.method.watch;
    const lines: ({ message: string } | { end: string })[] = [];
    let wake = () => {};
    let closed = false;
    let failure: unknown;
    const reading = new AbortController();
    const stop = () => { reading.abort(); };
    signal.addEventListener('abort', stop);
    if (signal.aborted) {stop();}
    void internalChannel().stream('rpc', 'watch', { method: `${EventService.typeName}/Watch`, message: toJsonString(input, request) }, line => {
        lines.push(line as (typeof lines)[number]);
        wake();
    }, reading.signal).catch(err => { failure = asConnectError(err); }).finally(() => { closed = true; wake(); });
    try {
        while (!signal.aborted) {
            const line = lines.shift();
            if (!line) {
                if (closed) {throw failure ?? new ConnectError('coc-server ended the live updates early', Code.Unavailable);}
                await new Promise<void>(resolve => { wake = resolve; });
                continue;
            }
            if ('end' in line) {
                const { error } = JSON.parse(line.end) as { error?: JsonValue };
                if (error) {throw errorFromJson(error, undefined, new ConnectError(line.end, Code.Internal));}
                return;
            }
            yield fromJsonString(output, line.message);
        }
    } finally {
        signal.removeEventListener('abort', stop);
        stop();
    }
}

/** Methods this server still answers itself, every stream among them; a call one answers `undefined` to is passed on. */
export type KeptHere<S extends DescService> = {
    [M in keyof S['method']]?: S['method'][M] extends DescMethodUnary<infer I, infer O>
        ? (request: MessageShape<I>, context: HandlerContext) => Promise<MessageInitShape<O> | undefined> | MessageInitShape<O>
        : ServiceImpl<S>[M];
};

/** Pass every method of `service` on; without coc-server each says that `part` needs it (`Comments need`). */
export function registerInCocServer<S extends DescService>(router: ConnectRouter, service: S, part: string, keptHere: KeptHere<S> = {}): void {
    const kept = keptHere as Record<string, ((request: never, context: HandlerContext) => unknown) | undefined>;
    const methods = service.methods.map(method => {
        if (method.methodKind !== 'unary') {
            if (!kept[method.localName]) {throw new Error(`${service.typeName}/${method.name} is a stream, which cannot be passed on`);}
            return [method.localName, kept[method.localName]];
        }
        return [method.localName, async (request: Parameters<typeof toJsonString>[1], context: HandlerContext) => {
            const answer = await kept[method.localName]?.(request as never, context);
            if (answer !== undefined) {return answer;}
            if (!internalChannel().configured) {throw needsRustServer(part);}
            return call(method as DescMethodUnary, request);
        }];
    });
    router.service(service, Object.fromEntries(methods) as ServiceImpl<S>);
}
