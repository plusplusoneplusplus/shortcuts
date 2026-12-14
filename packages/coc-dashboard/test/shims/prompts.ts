import { vi } from 'vitest';

// Built-in prompts go over ExtensionService (api/prompts). Component tests
// fake them as `client.admin.getPrompts` on the client they hand in; route
// `promptsApi(client)` to that fake, else to the real RPC facade. Tests of
// api/prompts itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/prompts', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/prompts')>();
    return {
        ...actual,
        promptsApi: ((client: { admin?: { getPrompts?: () => Promise<never> }; options: never }) => {
            const getPrompts = client.admin?.getPrompts;
            return typeof getPrompts === 'function' ? { getPrompts: () => getPrompts() } : actual.promptsApi(client);
        }) as unknown as typeof actual.promptsApi,
    };
});
