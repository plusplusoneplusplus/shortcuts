import { vi } from 'vitest';

// Prompt completion goes over ChatService.CompletePrompt (api/promptSuggestions). Component tests fake it
// as `client.suggestions.<op>` on the client they hand in; route `promptSuggestionsApi(client)`
// to that fake when present, else to the real RPC client. Tests of
// api/promptSuggestions itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/promptSuggestions', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/promptSuggestions')>();
    return {
        ...actual,
        promptSuggestionsApi: ((client: { suggestions?: unknown; options: never }) => client.suggestions ?? actual.promptSuggestionsApi(client)) as unknown as typeof actual.promptSuggestionsApi,
    };
});
