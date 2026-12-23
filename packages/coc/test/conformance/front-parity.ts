/**
 * One ChatService request answered by coc-server and by Node. The front owns
 * the service; the same request with `?node` is left to Node, and both answers
 * must match byte for byte, in both encodings.
 */
import * as http from 'http';
import { expect } from 'vitest';
import { fromBinary, fromJsonString, toBinary, toJsonString } from '@bufbuild/protobuf';
import { ChatService } from '@plusplusoneplusplus/coc-api';

export type ChatMethod = 'listMessages' | 'getChat' | 'listChats';

interface Answer { status: number; type?: string; body: Buffer; byFront: boolean }

/** One raw request; `?node` makes coc-server leave it to Node. */
function post(baseUrl: string, method: ChatMethod, request: object, { proto = false, node = false } = {}): Promise<Answer> {
    const { input, name } = ChatService.method[method];
    const text = JSON.stringify(request);
    const body = proto ? Buffer.from(toBinary(input, fromJsonString(input, text))) : Buffer.from(text);
    const url = new URL(`/rpc/${ChatService.typeName}/${name}${node ? '?node' : ''}`, baseUrl);
    return new Promise((resolve, reject) => {
        const req = http.request(url, {
            method: 'POST', headers: { 'content-type': `application/${proto ? 'proto' : 'json'}`, 'content-length': body.length },
        }, res => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
                // coc-server writes the type before the length, Node after it.
                const names = res.rawHeaders.map(header => header.toLowerCase());
                resolve({ status: res.statusCode ?? 0, type: res.headers['content-type'], body: Buffer.concat(chunks), byFront: names.indexOf('content-type') < names.indexOf('content-length') });
            });
        });
        req.on('error', reject);
        req.end(body);
    });
}

/** Both servers' answers to a request must match; answers the JSON one. `byFront`: coc-server answers it itself. */
export async function sameAnswer<T = Record<string, unknown>>(baseUrl: string, method: ChatMethod, request: object, byFront = true): Promise<T> {
    const { output } = ChatService.method[method];
    let answer: Answer | undefined;
    for (const proto of [true, false]) {
        const [ours, node] = await Promise.all([post(baseUrl, method, request, { proto }), post(baseUrl, method, request, { proto, node: true })]);
        const shown = ({ status, type, body }: Answer) => ({ status, type, text: proto && status === 200 ? toJsonString(output, fromBinary(output, body), { prettySpaces: 1 }) : body.toString() });
        expect(shown(ours), `${method} ${JSON.stringify(request)}`).toEqual(shown(node));
        if (proto) {expect(ours.body.equals(node.body), `${method} ${JSON.stringify(request)}: the same bytes`).toBe(true);}
        // An empty answer has no such order.
        if (node.body.length > 0) {expect([ours.byFront, node.byFront], `answered by coc-server: ${method} ${JSON.stringify(request)}`).toEqual([byFront, false]);}
        answer = ours;
    }
    return JSON.parse(answer!.body.toString()) as T;
}
