// A scripted stand-in for `copilot --headless --no-auto-update --stdio`:
// Content-Length framed JSON-RPC 2.0 on stdio, like vscode-jsonrpc.
//
// Requests it answers:
//   connect            -> { protocolVersion: 3, argv }   (argv = its own args)
//   echo               -> params
//   fail               -> error { code: -32001, message: 'nope', data: { why: 1 } }
//   fail_bare          -> error {}   (no code, no message)
//   ask                -> sends the client a `userInput.request` (id "srv-1"),
//                         then answers `ask` with the client's reply
//   notify_twice       -> two `session.event` notifications, then {}
//   split              -> {} written one byte at a time, with a junk frame
//                         (no Content-Length) before it
//   exit               -> writes `bye` to stderr and exits with code 3
'use strict';

function write(message) {
    const body = Buffer.from(JSON.stringify(message), 'utf8');
    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
    process.stdout.write(body);
}

const waiting = new Map();
let buffer = Buffer.alloc(0);

function onMessage(message) {
    if (message.method === undefined) {
        const reply = waiting.get(message.id);
        if (reply) {
            waiting.delete(message.id);
            reply(message);
        }
        return;
    }
    const { id, method, params } = message;
    switch (method) {
        case 'connect':
            write({ jsonrpc: '2.0', id, result: { protocolVersion: 3, argv: process.argv.slice(2) } });
            break;
        case 'echo':
            write({ jsonrpc: '2.0', id, result: params });
            break;
        case 'fail':
            write({ jsonrpc: '2.0', id, error: { code: -32001, message: 'nope', data: { why: 1 } } });
            break;
        case 'fail_bare':
            write({ jsonrpc: '2.0', id, error: {} });
            break;
        case 'ask':
            waiting.set('srv-1', reply => write({ jsonrpc: '2.0', id, result: reply.result ?? { error: reply.error } }));
            write({ jsonrpc: '2.0', id: 'srv-1', method: 'userInput.request', params: { question: 'ok?' } });
            break;
        case 'notify_twice':
            write({ jsonrpc: '2.0', method: 'session.event', params: { sessionId: 's', event: { type: 'a' } } });
            write({ jsonrpc: '2.0', method: 'session.event', params: { sessionId: 's', event: { type: 'b', text: 'héllo' } } });
            write({ jsonrpc: '2.0', id, result: {} });
            break;
        case 'split': {
            process.stdout.write('X-Junk: 1\r\n\r\n');
            const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result: { text: 'ünïcode' } }), 'utf8');
            const frame = Buffer.concat([Buffer.from(`content-length: ${body.length}\r\n\r\n`), body]);
            let i = 0;
            const tick = () => {
                if (i < frame.length) {
                    process.stdout.write(frame.subarray(i, i + 1));
                    i += 1;
                    setTimeout(tick, 1);
                }
            };
            tick();
            break;
        }
        case 'exit':
            process.stderr.write('bye\n');
            process.exit(3);
            break;
        default:
            write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unhandled method ${method}` } });
    }
}

process.stdin.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) return;
        const match = /content-length:\s*(\d+)/i.exec(buffer.subarray(0, end).toString());
        const length = Number(match[1]);
        if (buffer.length < end + 4 + length) return;
        const body = buffer.subarray(end + 4, end + 4 + length).toString('utf8');
        buffer = buffer.subarray(end + 4 + length);
        onMessage(JSON.parse(body));
    }
});
