/**
 * One request answered by coc-server and by Node. The front owns the service;
 * the same request with `?node` is left to Node, and both answers must match
 * byte for byte, in both encodings. Only the entries of `map` fields may come
 * in another order: Rust keeps none.
 */
import * as http from 'http';
import { expect } from 'vitest';
import { fromBinary, fromJsonString, toBinary, toJson, toJsonString, type DescMessage, type DescService } from '@bufbuild/protobuf';
import { ChatService } from '@plusplusoneplusplus/coc-api';
import { expectLogged, loggedAnswer } from './answer-log';

export type ChatMethod = 'listMessages' | 'getChat' | 'listChats' | 'updateChat' | 'updateMessage'
    | 'searchChats' | 'getAttachment' | 'listRecentPrompts' | 'listChatGroups' | 'getQueue' | 'updateQueue'
    | 'createChat' | 'sendMessage' | 'deleteChat' | 'stopChat' | 'answerQuestion' | 'compactChat' | 'retryNow' | 'forkChat' | 'deleteMessage';

interface Answer { status: number; type?: string; body: Buffer; byFront: boolean }

/** One raw request; `?node` makes coc-server leave it to Node. */
function post(baseUrl: string, service: DescService, method: string, request: object, { proto = false, node = false } = {}): Promise<Answer> {
    const { input, name } = service.method[method];
    const text = JSON.stringify(request);
    const body = proto ? Buffer.from(toBinary(input, fromJsonString(input, text))) : Buffer.from(text);
    const url = new URL(`/rpc/${service.typeName}/${name}${node ? '?node' : ''}`, baseUrl);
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

/** Without the ids, times, page marks and folders of this run. */
const unnamed = (text: string) => text.replaceAll(JSON.stringify(process.cwd()).slice(1, -1), '<cwd>').replace(/[^"\s]*\/(coc-[a-z-]+)-\w{6}(?=[/"\\])/g, '<$1>')
    .replace(/1\d{12}-[a-z0-9]{4,}/g, 'TASK')
    .replace(/("(?:nextP|p)ageToken":")[^"]+/g, '$1TOKEN').replace(/\b1[78]\d{11}\b/g, '0').replace(/[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}/g, 'UUID');

/** Whether the message, or one inside it, has a `map` field. */
function hasMap(message: DescMessage, seen = new Set<DescMessage>()): boolean {
    if (seen.has(message)) {return false;}
    seen.add(message);
    return message.fields.some(field => field.fieldKind === 'map' || (field.message !== undefined && hasMap(field.message, seen)));
}

/**
 * Both servers' answers to a request must match; answers the JSON one. `byFront`: coc-server answers it itself.
 * `except`: a field each server fills with its own time. `inTurn`: ask one after the other, for changes that would collide.
 */
export async function sameServiceAnswer<T = Record<string, unknown>>(baseUrl: string, service: DescService, method: string, request: object, byFront = true, except?: string, inTurn = false): Promise<T> {
    const { output } = service.method[method];
    const unordered = hasMap(output);
    const asked = `${method} ${JSON.stringify(request)}`;
    let answer: Answer | undefined;
    for (const proto of [true, false]) {
        const ask = (node: boolean) => post(baseUrl, service, method, request, { proto, node });
        const [ours, node] = inTurn ? [await ask(false), await ask(true)] : await Promise.all([ask(false), ask(true)]);
        const content = (body: Buffer) => {
            if (except) {
                const { [except]: own, ...rest } = (proto ? toJson(output, fromBinary(output, body)) : JSON.parse(body.toString())) as Record<string, unknown>;
                expect(own, `${asked}: ${except}`).toBeTruthy();
                return rest;
            }
            if (unordered) {return proto ? toJson(output, fromBinary(output, body)) : JSON.parse(body.toString());}
            return proto ? toJsonString(output, fromBinary(output, body), { prettySpaces: 1 }) : body.toString();
        };
        const shown = ({ status, type, body }: Answer) => ({ status, type, content: status === 200 ? content(body) : body.toString() });
        expect(shown(ours), asked).toEqual(shown(node));
        if (proto && !unordered && !except) {expect(ours.body.equals(node.body), `${asked}: the same bytes`).toBe(true);}
        // An empty answer has no such order.
        if (node.body.length > 0) {expect([ours.byFront, node.byFront], `answered by coc-server: ${asked}`).toEqual([byFront, false]);}
        answer = ours;
    }
    if (service === ChatService && !except) {expectLogged(loggedAnswer(unnamed(asked), answer!.status, unnamed(answer!.body.toString())));}
    return JSON.parse(answer!.body.toString()) as T;
}

export const sameAnswer = <T = Record<string, unknown>>(baseUrl: string, method: ChatMethod, request: object, byFront = true): Promise<T> =>
    sameServiceAnswer<T>(baseUrl, ChatService, method, request, byFront);

/** The JSON answer of one server to one request. */
export async function oneServiceAnswer(baseUrl: string, service: DescService, method: string, request: object, node = false): Promise<{ status: number; body: unknown; byFront: boolean }> {
    const { status, body, byFront } = await post(baseUrl, service, method, request, { node });
    return { status, body: JSON.parse(body.toString()), byFront };
}

export const oneAnswer = (baseUrl: string, method: ChatMethod, request: object, node = false) =>
    oneServiceAnswer(baseUrl, ChatService, method, request, node);
