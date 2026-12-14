import { vi } from 'vitest';
import { restChatSettings } from '../helpers/rest-chat-settings';

// Chat settings (rename, metadata, stop, delete, compaction, auto-compact, Chat
// Pad, pending resumes) go over ChatService, but component tests fake them as
// `client.processes.<method>` on the client they hand in, or fake the old REST
// routes on fetch. Route `chatSettings(client)` to the fake method when there is
// one, else to the old REST call through the client. Tests of api/chatSettings
// itself call `vi.unmock` on it.
vi.mock('../../src/react/api/chatSettings', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/chatSettings')>();
    return {
        ...actual,
        chatSettings: ((client: { processes?: Record<string, unknown>; request?: unknown }) => {
            const fake = client.processes;
            const rest = typeof client.request === 'function' ? restChatSettings(client as never) as Record<string, unknown> : {};
            return new Proxy({}, {
                get: (_target, prop) => {
                    if (prop === 'then') return undefined;
                    const faked = fake?.[prop as string];
                    if (typeof faked === 'function') return faked.bind(fake);
                    const value = rest[prop as string];
                    return value ?? (() => Promise.reject(new Error(`chatSettings.${String(prop)} is not faked in this test`)));
                },
            });
        }) as unknown as typeof actual.chatSettings,
    };
});
