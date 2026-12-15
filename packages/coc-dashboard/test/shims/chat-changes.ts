import { vi } from 'vitest';

// Chat live updates re-read each changed chat over RPC on the server's `chats`
// change signal. Component tests have no server: a test hands a changed
// chat's summary (or its removal) to the subscribers with `emitChatChange`
// from test/helpers/chat-changes.ts. Tests of the module itself call
// `vi.unmock` on it.
vi.mock('../../src/react/api/chatChanges', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/chatChanges')>();
    const { chatChangesFake } = await import('../helpers/chat-changes');
    return {
        ...actual,
        subscribeChatChanges: (client: unknown, listener: Parameters<typeof actual.subscribeChatChanges>[1]) => chatChangesFake.subscribe(client, listener),
    };
});
