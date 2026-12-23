/** What coc-server's MCP server settings (`rust/server/src/services/mcp_servers.rs`) ask and tell this process. */
import { invalidateCachedConfig } from '../../agents';
import type { FrontRegistration } from '../front-events';
import type { McpConfigOps } from './mcp-config-ops';
import type { McpServerToolsResult } from './mcp-tools-discovery';

export function mcpFrontRegistration({ mcpConfig }: { mcpConfig: Pick<McpConfigOps, 'config' | 'discoverTools'> }): FrontRegistration {
    return {
        events: {
            /** The front changed an MCP config file. */
            'mcp-config-changed': { fields: ['path'], handle: ({ path }) => invalidateCachedConfig(path) },
        },
        queries: {
            /**
             * The state of the servers a repo uses, by name, and with
             * `discoverTools` what connecting to each gave. Reads the config
             * files again, so chats use what the front shows.
             */
            'mcp-server-state': async ({ repoId, discoverTools }) => {
                if (typeof repoId !== 'string' || !repoId) {return undefined;}
                const [{ availableServers }, tools]: [Awaited<ReturnType<McpConfigOps['config']>>, Record<string, McpServerToolsResult>] = await Promise.all([
                    mcpConfig.config(repoId, true),
                    discoverTools === true ? mcpConfig.discoverTools(repoId, true) : {},
                ]);
                return {
                    servers: Object.fromEntries(availableServers.map(({ name, status, authStatus, authExpiresAt }) => [name, { status, authStatus, authExpiresAt }])),
                    // A schema goes as text, which keeps the order of its fields.
                    tools: Object.fromEntries(Object.entries(tools).map(([name, result]) => [name, {
                        ...result, tools: result.tools.map(tool => ({ ...tool, inputSchema: tool.inputSchema === undefined ? undefined : JSON.stringify(tool.inputSchema) })),
                    }])),
                };
            },
        },
    };
}
