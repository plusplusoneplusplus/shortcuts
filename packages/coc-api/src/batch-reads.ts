import { Code, ConnectError, type ConnectRouter } from '@connectrpc/connect';
import type { JsonValue } from '@bufbuild/protobuf';
import type { UniversalHandler, UniversalServerResponse } from '@connectrpc/connect/protocol';
import type { BatchRead } from './gen/coc/v1/server_pb';

/** Most reads one `ServerService.BatchReads` call may carry. */
export const MAX_BATCH_READS = 64;

/** Methods a batch may run: unary Get* and List* reads. */
const READ_NAME = /^(Get|List)[A-Z]/;

/** One finished read, as `BatchReadsResponse` carries it. */
export interface BatchReadResult {
    index: number;
    responseJson: string;
    errorCode: string;
    errorMessage: string;
}

export interface BatchReadsOptions {
    /** Ends every read still running (the batch call's own signal). */
    signal: AbortSignal;
    /** The batch call's request headers; each read sees them as its own. */
    header?: Headers;
    /** Called as each read starts; the function it returns, as it ends (for timing and stall logs). */
    onRead?: (method: string) => (() => void) | void;
    /** Runs each read (for per-read context such as timing); defaults to running it as is. */
    around?: (method: string, read: () => Promise<BatchReadResult>) => Promise<BatchReadResult>;
}

/** Headers a read must not inherit from the batch call. */
const OWN_HEADERS = ['content-type', 'content-length', 'content-encoding', 'connect-content-encoding', 'accept-encoding', 'transfer-encoding'];

function codeName(code: Code): string {
    // Code.InvalidArgument -> "invalid_argument", as Connect writes it on the wire.
    return Code[code].replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
}

function failure(index: number, err: unknown): BatchReadResult {
    const error = ConnectError.from(err);
    return { index, responseJson: '', errorCode: codeName(error.code), errorMessage: error.rawMessage };
}

async function readBody(body: UniversalServerResponse['body']): Promise<string> {
    if (!body) {return '';}
    if (body instanceof Uint8Array) {return new TextDecoder().decode(body);}
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of body) {
        chunks.push(chunk);
        size += chunk.length;
    }
    const all = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
        all.set(chunk, offset);
        offset += chunk.length;
    }
    return new TextDecoder().decode(all);
}

/** Runs one read through the router's own handler, exactly as an HTTP call would. */
async function runRead(handler: UniversalHandler, index: number, read: BatchRead, options: BatchReadsOptions): Promise<BatchReadResult> {
    let body: JsonValue;
    try {
        body = read.requestJson.trim() === '' ? {} : JSON.parse(read.requestJson) as JsonValue;
    } catch {
        return failure(index, new ConnectError(`request_json for ${read.method} is not JSON`, Code.InvalidArgument));
    }
    const header = new Headers(options.header);
    for (const name of OWN_HEADERS) {header.delete(name);}
    header.set('content-type', 'application/json');
    header.set('connect-protocol-version', '1');
    const done = options.onRead?.(read.method);
    try {
        const res = await handler({
            httpVersion: '1.1',
            method: 'POST',
            url: `http://batch${handler.requestPath}`,
            header,
            body,
            signal: options.signal,
        });
        const text = await readBody(res.body);
        if (res.status === 200) {
            return { index, responseJson: text, errorCode: '', errorMessage: '' };
        }
        // Connect unary errors are a JSON body { code, message }.
        let code = 'unknown';
        let message = text;
        try {
            const parsed = JSON.parse(text) as { code?: string; message?: string };
            code = parsed.code ?? code;
            message = parsed.message ?? '';
        } catch { /* not JSON: keep the text */ }
        return { index, responseJson: '', errorCode: code, errorMessage: message };
    } catch (err) {
        return failure(index, err);
    } finally {
        done?.();
    }
}

/**
 * Runs `reads` through `router`'s handlers, all at once, and yields each
 * result as soon as it is ready (not in request order). Only unary Get* and
 * List* methods run; any other method, an unknown one or bad JSON fails that
 * read alone. Shared by the real server and the mock.
 */
export async function* runBatchReads(router: ConnectRouter, reads: readonly BatchRead[], options: BatchReadsOptions): AsyncGenerator<BatchReadResult> {
    if (reads.length > MAX_BATCH_READS) {
        throw new ConnectError(`a batch carries at most ${MAX_BATCH_READS} reads (got ${reads.length})`, Code.InvalidArgument);
    }
    const handlers = new Map(router.handlers.map(handler => [handler.requestPath.replace(/^\/+/, ''), handler]));
    const pending = new Map<number, Promise<BatchReadResult>>();
    reads.forEach((read, index) => {
        const handler = handlers.get(read.method);
        const name = read.method.slice(read.method.lastIndexOf('/') + 1);
        let result: Promise<BatchReadResult>;
        if (!handler) {
            result = Promise.resolve(failure(index, new ConnectError(`${read.method} is not served here`, Code.Unimplemented)));
        } else if (handler.method.methodKind !== 'unary' || !READ_NAME.test(name)) {
            result = Promise.resolve(failure(index, new ConnectError(`${read.method} is not a read; a batch runs only Get* and List* calls`, Code.InvalidArgument)));
        } else {
            result = options.around
                ? options.around(read.method, () => runRead(handler, index, read, options))
                : runRead(handler, index, read, options);
        }
        pending.set(index, result);
    });
    while (pending.size > 0) {
        const next = await Promise.race(pending.values());
        pending.delete(next.index);
        yield next;
    }
}
