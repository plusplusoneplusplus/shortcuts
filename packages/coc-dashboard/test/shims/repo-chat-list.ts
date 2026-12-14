import { vi } from 'vitest';

// The repo chat list goes over ChatService.ListChats/DeleteChat (api/repoChatList),
// but component tests fake it either as `client.workspaces.<op>` (history,
// pinned, deleteHistory, deleteHistoryBulk) on the client they hand in, or as
// fetches to the old `/api/workspaces/:id/history|pinned` routes. Route
// `repoChatList(client)` to the first, else to a test-only REST client
// (test/helpers/rest-repo-chat-list.ts). Tests of api/repoChatList itself call
// `vi.unmock` on it.
vi.mock('../../src/react/api/repoChatList', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/repoChatList')>();
    const { restRepoChatListFor } = await import('../helpers/rest-repo-chat-list');
    return {
        ...actual,
        repoChatList: ((client: { workspaces?: Record<string, unknown>; options?: never }) => {
            const fake = client.workspaces;
            let real: Record<PropertyKey, unknown> | undefined;
            const realApi = () => {
                try { real ??= restRepoChatListFor(client as never) as unknown as Record<PropertyKey, unknown>; } catch { real = {}; }
                return real;
            };
            return new Proxy({}, {
                get: (_target, prop) => {
                    if (prop === 'then') return undefined;
                    const faked = fake?.[prop as string];
                    if (typeof faked === 'function') return faked.bind(fake);
                    const value = realApi()[prop];
                    return value ?? (() => Promise.reject(new Error(`repoChatList.${String(prop)} is not faked in this test`)));
                },
            });
        }) as unknown as typeof actual.repoChatList,
    };
});
