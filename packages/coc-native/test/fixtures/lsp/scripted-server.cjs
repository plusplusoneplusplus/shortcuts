#!/usr/bin/env node
// A scripted language server for language-server-connection.test.ts. It
// speaks `Content-Length` framed JSON-RPC over stdio and does what each
// request's method says:
//   echo            -> result: params
//   noResult        -> a response without `result`
//   fail            -> error { code: -32001, message: 'boom', data: { why: 'test' } }
//   slow            -> never replies
//   lateReply       -> replies { late: true } after params.ms
//   received        -> every message received so far, and the raw bytes of the first
//   raw             -> writes params.chunks (strings, or { base64 }) to stdout,
//                      params.delayMs apart, then replies null
//   notify          -> sends notification params.method with params.params, replies null
//   ask             -> sends a request (id params.id, method params.method, params
//                      params.params) to the client and replies with its answer
//   stderr          -> writes params.text to stderr, replies null
// Notifications: `exit` exits with params.code (default 0).
const received = [];
let firstRaw;
let buffer = Buffer.alloc(0);
const waiting = new Map();

function write(message) {
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    process.stdout.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body]));
}

function reply(id, result) {
    write({ jsonrpc: '2.0', id, result });
}

async function handle(message) {
    received.push(message);
    if (message.method === undefined) {
        const resolve = waiting.get(message.id);
        if (resolve) {
            waiting.delete(message.id);
            resolve(message);
        }
        return;
    }
    if (message.id === undefined) {
        if (message.method === 'exit') process.exit(message.params?.code ?? 0);
        return;
    }
    const { id, method, params } = message;
    switch (method) {
        case 'echo':
            return reply(id, params);
        case 'noResult':
            return write({ jsonrpc: '2.0', id });
        case 'fail':
            return write({ jsonrpc: '2.0', id, error: { code: -32001, message: 'boom', data: { why: 'test' } } });
        case 'slow':
            return;
        case 'lateReply':
            setTimeout(() => reply(id, { late: true }), params.ms);
            return;
        case 'received':
            return reply(id, { messages: received.slice(0, -1), firstRaw });
        case 'raw':
            for (const chunk of params.chunks) {
                process.stdout.write(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk.base64, 'base64'));
                if (params.delayMs) await new Promise((resolve) => setTimeout(resolve, params.delayMs));
            }
            return reply(id, null);
        case 'notify':
            write({ jsonrpc: '2.0', method: params.method, params: params.params });
            return reply(id, null);
        case 'ask': {
            const answer = new Promise((resolve) => waiting.set(params.id, resolve));
            write({ jsonrpc: '2.0', id: params.id, method: params.method, params: params.params });
            return reply(id, await answer);
        }
        case 'stderr':
            process.stderr.write(params.text);
            return reply(id, null);
        default:
            return write({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown ${method}` } });
    }
}

process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
        const separator = buffer.indexOf('\r\n\r\n');
        if (separator < 0) return;
        const length = Number(/Content-Length: (\d+)/.exec(buffer.subarray(0, separator).toString('ascii'))[1]);
        const end = separator + 4 + length;
        if (buffer.length < end) return;
        if (firstRaw === undefined) firstRaw = buffer.subarray(0, end).toString('utf8');
        const body = buffer.subarray(separator + 4, end).toString('utf8');
        buffer = buffer.subarray(end);
        void handle(JSON.parse(body));
    }
});
process.stdin.on('end', () => process.exit(0));
