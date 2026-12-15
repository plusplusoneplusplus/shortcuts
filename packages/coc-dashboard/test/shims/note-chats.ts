import { vi } from 'vitest';

// Notes chats start over ChatService.CreateChat (features/notes/noteChats),
// but component tests fake them as `client.notes.createChat(workspaceId, request)`
// on the client they hand in. Route `createNoteChat(client, ...)` to that fake;
// a client without it uses the real RPC call.
vi.mock('../../src/react/features/notes/noteChats', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/features/notes/noteChats')>();
    return {
        ...actual,
        createNoteChat: ((client: { notes?: { createChat?: (...args: unknown[]) => Promise<unknown> } }, workspaceId: string, request: unknown) =>
            typeof client.notes?.createChat === 'function'
                ? client.notes.createChat(workspaceId, request)
                : actual.createNoteChat(client as never, workspaceId, request as never)) as typeof actual.createNoteChat,
    };
});
