import { vi } from 'vitest';

// LLM tool settings go over ExtensionService (api/llmTools). Component tests
// fake them as `client.preferences.getLlmToolsConfig` /
// `updateLlmToolsConfig` on the client they hand in; route
// `llmToolsApi(client)` to those fakes, else to the real RPC facade. Tests of
// api/llmTools itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/llmTools', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/llmTools')>();
    type Fakes = { getLlmToolsConfig?: (ws: string) => Promise<never>; updateLlmToolsConfig?: (ws: string, u: unknown) => Promise<never> };
    return {
        ...actual,
        llmToolsApi: ((client: { preferences?: Fakes; options: never }) => {
            const fakes = client.preferences;
            if (typeof fakes?.getLlmToolsConfig !== 'function' && typeof fakes?.updateLlmToolsConfig !== 'function') {return actual.llmToolsApi(client);}
            return {
                getLlmToolsConfig: (ws: string) => fakes.getLlmToolsConfig!(ws),
                updateLlmToolsConfig: (ws: string, u: unknown) => fakes.updateLlmToolsConfig!(ws, u),
            };
        }) as unknown as typeof actual.llmToolsApi,
    };
});
