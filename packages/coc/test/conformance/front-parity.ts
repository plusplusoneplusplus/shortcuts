/**
 * Requests to coc-server's Connect services in both encodings, which must be
 * answered the same.
 */
import * as http from 'http';
import { expect } from 'vitest';
import { fromBinary, fromJsonString, toBinary, toJson, type DescService } from '@bufbuild/protobuf';
import { ChatService } from '@plusplusoneplusplus/coc-api';
import { expectLogged, loggedAnswer } from './answer-log';

export type ChatMethod = 'listMessages' | 'getChat' | 'listChats' | 'updateChat' | 'updateMessage'
    | 'searchChats' | 'getAttachment' | 'listRecentPrompts' | 'listChatGroups' | 'getQueue' | 'updateQueue'
    | 'createChat' | 'sendMessage' | 'deleteChat' | 'stopChat' | 'answerQuestion' | 'compactChat' | 'retryNow' | 'forkChat' | 'deleteMessage';

interface Answer { status: number; body: Buffer }

/** One raw request. */
function post(baseUrl: string, service: DescService, method: string, request: object, proto = false): Promise<Answer> {
    const { input, name } = service.method[method];
    const text = JSON.stringify(request);
    const body = proto ? Buffer.from(toBinary(input, fromJsonString(input, text))) : Buffer.from(text);
    const url = new URL(`/rpc/${service.typeName}/${name}`, baseUrl);
    return new Promise((resolve, reject) => {
        const req = http.request(url, {
            method: 'POST', headers: { 'content-type': `application/${proto ? 'proto' : 'json'}`, 'content-length': body.length },
        }, res => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
        });
        req.on('error', reject);
        req.end(body);
    });
}

/** Without the ids, times, page marks and folders of this run. */
const unnamed = (text: string) => text.replaceAll(JSON.stringify(process.cwd()).slice(1, -1), '<cwd>').replace(/[^"\s]*\/(coc-[a-z-]+)-\w{6}(?=[/"\\])/g, '<$1>')
    .replace(/1\d{12}-[a-z0-9]{4,}/g, 'TASK')
    .replace(/("(?:nextP|p)ageToken":")[^"]+/g, '$1TOKEN').replace(/\b1[78]\d{11}\b/g, '0').replace(/[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}/g, 'UUID');

/**
 * The JSON answer to a request, once the binary encoding has given the same one. `except`: a field with the
 * time of the call. `inTurn`: ask one after the other, for changes that would collide.
 */
export async function sameServiceAnswer<T = Record<string, unknown>>(baseUrl: string, service: DescService, method: string, request: object, except?: string, inTurn = false): Promise<T> {
    const { output } = service.method[method];
    const asked = `${method} ${JSON.stringify(request)}`;
    const ask = (proto: boolean) => post(baseUrl, service, method, request, proto);
    const [binary, answer] = inTurn ? [await ask(true), await ask(false)] : await Promise.all([ask(true), ask(false)]);
    const shown = ({ status, body }: Answer, proto: boolean) => {
        const content = (status === 200 && proto ? toJson(output, fromBinary(output, body)) : JSON.parse(body.toString())) as Record<string, unknown>;
        if (!except) {return { status, content };}
        const { [except]: own, ...rest } = content;
        expect(own, `${asked}: ${except}`).toBeTruthy();
        return { status, content: rest };
    };
    expect(shown(binary, true), asked).toEqual(shown(answer, false));
    if (service === ChatService && !except) {expectLogged(loggedAnswer(unnamed(asked), answer.status, unnamed(answer.body.toString())));}
    return JSON.parse(answer.body.toString()) as T;
}

export const sameAnswer = <T = Record<string, unknown>>(baseUrl: string, method: ChatMethod, request: object): Promise<T> =>
    sameServiceAnswer<T>(baseUrl, ChatService, method, request);

/** The JSON answer to one request. */
export async function oneServiceAnswer(baseUrl: string, service: DescService, method: string, request: object): Promise<{ status: number; body: unknown }> {
    const { status, body } = await post(baseUrl, service, method, request);
    return { status, body: JSON.parse(body.toString()) };
}

export const oneAnswer = (baseUrl: string, method: ChatMethod, request: object) =>
    oneServiceAnswer(baseUrl, ChatService, method, request);
