/**
 * An open EventService.Watch stream, over HTTP in either encoding or over the
 * dashboard's WebSocket, with everything it has sent. With `node`, an HTTP
 * stream comes through Node, which passes it on from coc-server, so a test can
 * compare the two. Only coc-server opens WebSockets.
 */
import * as http from 'http';
import { gunzipSync } from 'zlib';
import WebSocket from 'ws';
import { fromJson, toBinary, type JsonValue } from '@bufbuild/protobuf';
import { WatchRequestSchema } from '@plusplusoneplusplus/coc-api';

export const METHOD = 'coc.v1.EventService/Watch';

/** `deadline` is JSON whose client waits for a second. */
export type Transport = 'json' | 'proto' | 'gzip' | 'deadline' | 'socket';

/** An open stream: everything it has sent, one entry per message, and how it opened. */
export interface Stream { sent: string[]; head: unknown; ended: Promise<void>; close(): void }

function envelope(message: Uint8Array): Buffer {
    const head = Buffer.alloc(5);
    head.writeUInt32BE(message.length, 1);
    return Buffer.concat([head, message]);
}

export function overHttp(baseUrl: string, transport: Transport, request: JsonValue, node: boolean, method = METHOD): Promise<Stream> {
    const codec = transport === 'proto' ? 'proto' : 'json';
    const body = envelope(codec === 'proto' ? toBinary(WatchRequestSchema, fromJson(WatchRequestSchema, request)) : Buffer.from(JSON.stringify(request)));
    return new Promise((resolve, reject) => {
        const req = http.request(new URL(`/rpc/${method}${node ? '?node' : ''}`, baseUrl), {
            method: 'POST',
            headers: {
                'content-type': `application/connect+${codec}`, 'connect-protocol-version': '1', 'content-length': body.length, origin: 'http://localhost:3000',
                ...(transport === 'gzip' ? { 'connect-accept-encoding': 'gzip' } : {}),
                ...(transport === 'deadline' ? { 'connect-timeout-ms': '1000' } : {}),
            },
        }, res => {
            const sent: string[] = [];
            let buffer = Buffer.alloc(0);
            res.on('data', (chunk: Buffer) => {
                buffer = Buffer.concat([buffer, chunk]);
                while (buffer.length >= 5 && buffer.length >= 5 + buffer.readUInt32BE(1)) {
                    const end = 5 + buffer.readUInt32BE(1);
                    const message = buffer.subarray(5, end);
                    const text = (buffer[0] & 1 ? gunzipSync(message) : message).toString(codec === 'proto' && !(buffer[0] & 2) ? 'hex' : 'utf-8');
                    sent.push(`${buffer[0]} ${text}`);
                    buffer = buffer.subarray(end);
                }
            });
            res.on('error', () => { /* closed by the test */ });
            const { date: _, connection: _c, 'keep-alive': _k, ...headers } = res.headers;
            resolve({
                sent, head: { status: res.statusCode, headers },
                ended: new Promise(done => res.once('close', () => done())), close: () => req.destroy(),
            });
        });
        req.on('error', reject);
        req.end(body);
    });
}

export function overSocket(baseUrl: string, first: string): Promise<Stream> {
    const ws = new WebSocket(`${baseUrl.replace('http', 'ws')}/ws/rpc`, { origin: 'http://localhost:3000' });
    const sent: string[] = [];
    ws.on('message', (data, binary) => { sent.push(`${binary ? 'binary ' : ''}${String(data)}`); });
    const ended = new Promise<void>(done => ws.once('close', (code, reason) => { sent.push(`close ${code} ${String(reason)}`); done(); }));
    return new Promise((resolve, reject) => {
        ws.once('error', reject);
        ws.once('open', () => {
            ws.send(first);
            resolve({ sent, head: ws.protocol, ended, close: () => ws.close() });
        });
    });
}

export const until = async (what: string, done: () => boolean) => {
    for (const end = Date.now() + 15_000; !done();) {
        if (Date.now() > end) {throw new Error(`timed out waiting for ${what}`);}
        await new Promise(resolve => setTimeout(resolve, 20));
    }
};

/** The same stream twice: from coc-server directly and through Node, or over two WebSockets. */
export const openBoth = (baseUrl: string, transport: Transport, request: JsonValue): Promise<Stream[]> => Promise.all([false, true].map(node => transport === 'socket'
    ? overSocket(baseUrl, JSON.stringify({ method: METHOD, request }))
    : overHttp(baseUrl, transport, request, node)));
