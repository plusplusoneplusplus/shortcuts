/**
 * A language server that never publishes diagnostics: it answers
 * `textDocument/diagnostic` with one item naming the text it was asked
 * about, and asks for a refresh on `test/refresh`. The first request after a
 * text containing "busy" is refused with `ServerCancelled`.
 */
let buffer = Buffer.alloc(0);
let text = '';
let refused = false;
const send = (message) => {
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
    process.stdout.write(body);
};

function handle({ id, method, params, result }) {
    if (method === 'initialize') {
        send({ id, result: { capabilities: params.capabilities } });
    } else if (method === 'textDocument/didOpen') {
        text = params.textDocument.text;
    } else if (method === 'textDocument/didChange') {
        text = params.contentChanges[0].text;
    } else if (method === 'textDocument/diagnostic') {
        if (text.includes('busy') && !refused) {
            refused = true;
            send({ id, error: { code: -32802, message: 'cancelled' } });
        } else {
            send({ id, result: { kind: 'full', resultId: text, items: [{ message: text }] } });
        }
    } else if (method === 'test/refresh') {
        text = 'refreshed';
        send({ id: 'refresh-1', method: 'workspace/diagnostic/refresh' });
    } else if (id === 'refresh-1') {
        send({ method: 'test/refreshAnswered', params: { result } });
    }
}

process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) return;
        const length = Number(/Content-Length: (\d+)/.exec(buffer.subarray(0, end).toString())[1]);
        if (buffer.length < end + 4 + length) return;
        const body = buffer.subarray(end + 4, end + 4 + length).toString();
        buffer = buffer.subarray(end + 4 + length);
        handle(JSON.parse(body));
    }
});
