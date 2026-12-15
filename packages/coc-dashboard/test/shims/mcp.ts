import { vi } from 'vitest';

// MCP servers go over ExtensionService (api/mcp). Component tests fake them
// either as `client.workspaces.<getMcpConfig|...>` on the client they hand in,
// or as fetches to the old `/api/workspaces/:id/mcp-config*` routes; route
// `mcpApi(client)` to the first, else to a test-only REST client
// (test/helpers/rest-mcp-client.ts). Tests of api/mcp itself call `vi.unmock`
// on this module.
vi.mock('../../src/react/api/mcp', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/mcp')>();
    const { restMcpFor } = await import('../helpers/rest-mcp-client');
    type Fakes = Record<string, ((...args: unknown[]) => unknown) | undefined>;
    const NAMES: Record<string, string> = {
        getConfig: 'getMcpConfig', updateConfig: 'updateMcpConfig', discoverTools: 'discoverMcpTools', detail: 'getMcpServerDetail',
        add: 'addMcpServer', update: 'updateMcpServer', migrate: 'migrateMcpServer', delete: 'deleteMcpServer',
    };
    const fromFakes = (fakes: Fakes, fallback: () => Record<string, (...args: unknown[]) => unknown>) => new Proxy({}, {
        get: (_t, op: string) => (...args: unknown[]) => {
            const fake = fakes[NAMES[op] ?? op];
            return fake ? fake(...args) : fallback()[op](...args);
        },
    });
    return {
        ...actual,
        mcpApi: ((client: { workspaces?: Fakes; options: never }) => {
            const fakes = client.workspaces;
            const rest = () => restMcpFor(client) as unknown as Record<string, (...args: unknown[]) => unknown>;
            return fakes && Object.values(NAMES).some(n => typeof fakes[n] === 'function') ? fromFakes(fakes, rest) : rest();
        }) as unknown as typeof actual.mcpApi,
    };
});
