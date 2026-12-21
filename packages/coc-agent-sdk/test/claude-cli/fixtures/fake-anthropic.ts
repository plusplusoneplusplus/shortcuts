/**
 * A scripted Anthropic Messages API for running the real Claude Code CLI
 * without credentials: each streamed `/v1/messages` call takes the next
 * reply (a text answer or one tool call); anything else gets `{}`.
 */
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';

export type FakeReply = { text: string } | { tool: string; input: Record<string, unknown> };

export interface FakeAnthropic {
    url: string;
    /** Model and message count of each streamed messages call, in order. */
    calls: Array<{ model: string; messages: number }>;
    close(): Promise<void>;
}

export function startFakeAnthropic(script: FakeReply[]): Promise<FakeAnthropic> {
    const calls: FakeAnthropic['calls'] = [];
    const server: Server = createServer((req, res) => {
        let body = '';
        req.on('data', chunk => (body += chunk));
        req.on('end', () => {
            let request: { model?: string; messages?: unknown[]; stream?: boolean } = {};
            try {
                request = JSON.parse(body || '{}');
            } catch {
                // not JSON: answered with {} below
            }
            const url = req.url ?? '';
            if (!url.startsWith('/v1/messages') || url.includes('count_tokens')) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(url.includes('count_tokens') ? '{"input_tokens":10}' : '{}');
                return;
            }
            const reply = request.stream ? script.shift() ?? { text: 'ok' } : { text: 'ok' };
            const model = request.model ?? 'unknown';
            if (!request.stream) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    id: 'msg_side', type: 'message', role: 'assistant', model,
                    content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
                    usage: { input_tokens: 5, output_tokens: 2 },
                }));
                return;
            }
            calls.push({ model, messages: request.messages?.length ?? 0 });
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            const send = (type: string, data: Record<string, unknown>) =>
                res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
            send('message_start', {
                message: {
                    id: `msg_${calls.length}`, type: 'message', role: 'assistant', model, content: [],
                    stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 },
                },
            });
            if ('tool' in reply) {
                send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: `toolu_${calls.length}`, name: reply.tool, input: {} } });
                send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(reply.input) } });
                send('content_block_stop', { index: 0 });
                send('message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } });
            } else {
                send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
                send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: reply.text } });
                send('content_block_stop', { index: 0 });
                send('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } });
            }
            send('message_stop', {});
            res.end();
        });
    });
    return new Promise(resolve => {
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address() as AddressInfo;
            resolve({
                url: `http://127.0.0.1:${port}`,
                calls,
                close: () => new Promise(done => server.close(() => done())),
            });
        });
    });
}
