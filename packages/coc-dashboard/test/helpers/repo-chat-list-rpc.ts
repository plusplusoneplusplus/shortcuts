/**
 * Opt-in test mock for features/chat/repoChatRows: component tests that hand
 * in clients faking a repo's chat list rows as `client.workspaces.history`
 * (`(workspaceId, query, { signal }?)` -> `{ history, hasMore }`) and
 * `client.workspaces.pinned` (`(workspaceId)` -> `{ entries }`) keep their row
 * shapes; anything not faked goes to the real ListChats call.
 *
 *     vi.mock('…/src/react/features/chat/repoChatRows', async (importOriginal) =>
 *         (await import('…/test/helpers/repo-chat-list-rpc')).repoChatRowsViaClient(await importOriginal()));
 */
type Rows = typeof import('../../src/react/features/chat/repoChatRows');

export function repoChatRowsViaClient(actual: Rows): Rows {
    return {
        ...actual,
        listRepoChatHistory: ((client: any, workspaceId: string, query?: any, signal?: AbortSignal) => {
            const fake = client?.workspaces?.history;
            return typeof fake === 'function'
                ? fake.call(client.workspaces, workspaceId, query, signal ? { signal } : undefined)
                : actual.listRepoChatHistory(client, workspaceId, query, signal);
        }) as Rows['listRepoChatHistory'],
        listRepoPinnedChats: ((client: any, workspaceId: string) => {
            const fake = client?.workspaces?.pinned;
            return typeof fake === 'function' ? fake.call(client.workspaces, workspaceId) : actual.listRepoPinnedChats(client, workspaceId);
        }) as Rows['listRepoPinnedChats'],
    };
}
