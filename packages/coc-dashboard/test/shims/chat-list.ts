import { vi } from 'vitest';

// Chat folders, group pins/folders, pin order and seen state go over
// ProjectService (api/chatList). Component tests fake them either as
// `client.processes.<op>` / `client.seenState.<op>` on the client they hand
// in (the REST-era client methods), or as fetches to the old
// `/api/workspaces/:ws/{chat-folders,...,seen-state}` routes. Route
// `chatListApi(client)` per call to the first when the fake has it, else to a
// test-only REST client (test/helpers/rest-chat-list-client.ts) for real
// clients; a bare fake without the op leaves it undefined, as before. Tests of
// api/chatList itself call `vi.unmock` on this module.
const SEEN: Record<string, string> = { getMap: 'getMap', updateMany: 'updateMany', markUnseen: 'markUnseen', getUnseenCount: 'getUnseenCount' };

vi.mock('../../src/react/api/chatList', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/chatList')>();
    const { restChatListFor } = await import('../helpers/rest-chat-list-client');
    const chatListApi = (client: any) => {
        const isReal = !!client?.options && typeof client?.options === 'object';
        let rest: Record<string, unknown> | undefined;
        return new Proxy({}, {
            get(_t, prop: string) {
                const fakeOwner = SEEN[prop] ? client?.seenState : client?.processes;
                const fake = fakeOwner?.[prop];
                if (typeof fake === 'function') {return fake.bind(fakeOwner);}
                if (!isReal) {return undefined;}
                rest ??= restChatListFor(client) as unknown as Record<string, unknown>;
                return rest[prop];
            },
        });
    };
    return { ...actual, chatListApi: chatListApi as unknown as typeof actual.chatListApi };
});
