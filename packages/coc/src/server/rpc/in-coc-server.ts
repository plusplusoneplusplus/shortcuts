/**
 * Services whose code is only in coc-server. Its front answers their calls
 * itself; one that reaches this server all the same (from a phone or another
 * computer, whose gate is here, over gRPC, or from another CoC server) is
 * passed on over the internal channel (`rust/server/src/relayed_calls.rs`).
 */
import { fromJsonString, toJsonString, type DescMethodUnary, type DescService, type JsonValue } from '@bufbuild/protobuf';
import { Code, ConnectError, type ConnectRouter, type HandlerContext, type ServiceImpl } from '@connectrpc/connect';
import { errorFromJson } from '@connectrpc/connect/protocol-connect';
import { internalChannel, InternalChannelError } from '@plusplusoneplusplus/coc-native';
import { needsRustServer } from '../shared/needs-rust-server';

/** Longer than coc-server lets any call run: it ends them, not this server. */
const TIMEOUT_MS = 30 * 60_000;

type Answer = { message: string } | { error: string; headers: Record<string, string> };

async function call(method: DescMethodUnary, request: Parameters<typeof toJsonString>[1]): Promise<unknown> {
    const name = `${method.parent.typeName}/${method.name}`;
    let answer: Answer;
    try {
        answer = await internalChannel().call<Answer>('rpc', 'call', { method: name, message: toJsonString(method.input, request) }, TIMEOUT_MS);
    } catch (err) {
        if (!(err instanceof InternalChannelError)) {throw err;}
        throw new ConnectError(err.message, err.code === 'unavailable' ? Code.Unavailable : err.code === 'not_found' ? Code.Unimplemented : Code.Internal);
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

/** Methods this server still answers itself, by local name; a call one answers `undefined` to is passed on. */
export type KeptHere = Record<string, (request: never, context: HandlerContext) => Promise<unknown>>;

/** Pass every method of `service` on; without coc-server each says that `part` needs it (`Comments need`). */
export function registerInCocServer(router: ConnectRouter, service: DescService, part: string, keptHere: KeptHere = {}): void {
    const methods = service.methods.map(method => {
        if (method.methodKind !== 'unary') {throw new Error(`${service.typeName}/${method.name} is a stream, which cannot be passed on`);}
        return [method.localName, async (request: Parameters<typeof toJsonString>[1], context: HandlerContext) => {
            const answer = await keptHere[method.localName]?.(request as never, context);
            if (answer !== undefined) {return answer;}
            if (!internalChannel().configured) {throw needsRustServer(part);}
            return call(method as DescMethodUnary, request);
        }];
    });
    router.service(service, Object.fromEntries(methods) as ServiceImpl<DescService>);
}
