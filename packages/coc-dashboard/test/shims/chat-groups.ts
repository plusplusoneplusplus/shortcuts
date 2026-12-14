import { vi } from 'vitest';

// Chat groups and recent prompts go over ChatService, but component tests fake
// them as `client.taskGroups.list` / `client.promptHistory.list` on the client
// they hand in. Route `chatGroupsApi(client)` / `promptHistoryApi(client)` to
// those fakes; without one, the list is empty. Tests of api/chatGroups itself
// call `vi.unmock` on it.
vi.mock('../../src/react/api/chatGroups', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/chatGroups')>();
    const fakeOf = (client: unknown, area: string) => (client as Record<string, { list?: (...a: unknown[]) => unknown } | undefined>)?.[area];
    return {
        ...actual,
        chatGroupsApi: ((client: unknown) => ({
            list: (...args: unknown[]) => {
                const fake = fakeOf(client, 'taskGroups');
                return fake?.list ? fake.list(...args) : Promise.resolve([]);
            },
        })) as unknown as typeof actual.chatGroupsApi,
        promptHistoryApi: ((client: unknown) => ({
            list: (...args: unknown[]) => {
                const fake = fakeOf(client, 'promptHistory');
                return fake?.list ? fake.list(...args) : Promise.resolve({ items: [] });
            },
        })) as unknown as typeof actual.promptHistoryApi,
    };
});
