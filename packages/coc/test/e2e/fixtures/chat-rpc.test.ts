import { describe, expect, it } from 'vitest';
import type { Route } from '@playwright/test';
import { chatActivityBody, watchedChat, watchedChats } from './chat-rpc';

function routeWith(subscriptions: unknown[]): Route {
    const body = Buffer.from(JSON.stringify({ subscriptions }));
    const header = Buffer.alloc(5);
    header.writeUInt32BE(body.length, 1);
    return { request: () => ({ postDataBuffer: () => Buffer.concat([header, body]) }) } as Route;
}

describe('multiplexed chat Watch fixtures', () => {
    it('finds the main subscription even when a warm subscription comes first', () => {
        const route = routeWith([
            { id: 'changes', changes: {} },
            { id: 'chat', chat: { chatId: 'c', activity: true, warmOnly: true } },
            { id: 'chat-42', chat: { chatId: 'c', activity: true } },
        ]);
        expect(watchedChats(route)).toEqual([
            { id: 'chat', chatId: 'c', warmOnly: true },
            { id: 'chat-42', chatId: 'c', warmOnly: false },
        ]);
        expect(watchedChat(route)).toEqual({ id: 'chat-42', chatId: 'c', warmOnly: false });
    });

    it('addresses activity to every matching reader ID rather than a fixed chat ID', () => {
        const activity = { kind: 'chunk', data: { content: 'token' } };
        let body = chatActivityBody([activity], false, ['chat-42', 'chat-43']);
        const messages = [];
        while (body.length) {
            const length = body.readUInt32BE(1);
            messages.push(JSON.parse(body.subarray(5, 5 + length).toString()));
            body = body.subarray(5 + length);
        }
        expect(messages).toEqual([
            { heartbeat: true },
            { subscriptionId: 'chat-42', activity },
            { subscriptionId: 'chat-43', activity },
        ]);
    });
});
