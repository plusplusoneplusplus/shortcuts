import { vi } from 'vitest';

// Quick Ask goes over ChatService, but component and hook tests fake the old
// REST wire (`/api/processes/:id/sidenotes`, `/api/quick-ask/answer`) through
// `requestForWorkspace` or the owner client's `request`. Send `quickAskApi`
// calls down that wire. Tests of api/quickAsk itself call `vi.unmock` on it.
vi.mock('../../src/react/api/quickAsk', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/quickAsk')>();
    // Namespaces, read per call: tests mock these modules with only the exports they use.
    const cloneRegistry = await import('../../src/react/repos/cloneRegistry');
    const cocClient = await import('../../src/react/api/cocClient');
    type Owner = { request<T>(path: string, options?: unknown): Promise<T> };
    return {
        ...actual,
        quickAskApi: ((workspaceId: string, owner?: Owner) => {
            const send = <T,>(path: string, init?: RequestInit): Promise<T> => owner
                ? (init ? owner.request<T>(path, cocClient.toSpaCocRequestOptions(init)) : owner.request<T>(path))
                : (init ? cloneRegistry.requestForWorkspace<T>(workspaceId, path, init) : cloneRegistry.requestForWorkspace<T>(workspaceId, path));
            const ws = `workspace=${encodeURIComponent(workspaceId)}`;
            const notes = (chatId: string, rest = '') => `/api/processes/${encodeURIComponent(chatId)}/sidenotes${rest}?${ws}`;
            const post = (body: unknown, signal?: AbortSignal): RequestInit => ({
                method: 'POST',
                ...(signal ? { signal } : {}),
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            return {
                listSidenotes: (chatId: string) => send(notes(chatId)),
                createSidenote: (chatId: string, body: unknown) => send(notes(chatId), post(body)),
                followUpSidenote: (chatId: string, id: string, question: string) =>
                    send(notes(chatId, `/${encodeURIComponent(id)}/follow-up`), post({ question })),
                deleteSidenote: (chatId: string, id: string) => send(notes(chatId, `/${encodeURIComponent(id)}`), { method: 'DELETE' }),
                answer: (body: unknown, options?: { signal?: AbortSignal }) => send(`/api/quick-ask/answer?${ws}`, post(body, options?.signal)),
            };
        }) as unknown as typeof actual.quickAskApi,
    };
});
