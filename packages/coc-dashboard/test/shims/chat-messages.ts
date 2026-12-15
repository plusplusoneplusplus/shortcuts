import { vi } from 'vitest';
import { restChatMessages } from '../helpers/rest-chat-messages';

// Sending a message and retargeting a Notes chat go over ChatService, but
// component tests fake them as `client.processes.sendMessage` /
// `client.notes.setChatNote` on the client they hand in, or fake the old REST
// routes on fetch. Route `chatMessages(client)` to the fake method when there
// is one, else to the old REST call through the client. Tests of
// api/chatMessages itself call `vi.unmock` on it.
vi.mock('../../src/react/api/chatMessages', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/chatMessages')>();
    return {
        ...actual,
        chatMessages: ((client: { processes?: Record<string, unknown>; notes?: Record<string, unknown>; request?: unknown }) => {
            const rest = typeof client.request === 'function' ? restChatMessages(client as never) as Record<string, unknown> : {};
            return new Proxy({}, {
                get: (_target, prop) => {
                    if (prop === 'then') return undefined;
                    const owner = prop === 'setChatNote' ? client.notes : client.processes;
                    const faked = owner?.[prop as string];
                    if (typeof faked === 'function') return faked.bind(owner);
                    const value = rest[prop as string];
                    return value ?? (() => Promise.reject(new Error(`chatMessages.${String(prop)} is not faked in this test`)));
                },
            });
        }) as unknown as typeof actual.chatMessages,
    };
});
