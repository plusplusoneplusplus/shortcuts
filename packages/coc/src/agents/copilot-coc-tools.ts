/**
 * Copilot wiring for CoC's own LLM tools over MCP.
 *
 * Copilot receives the per-turn CoC tool bundle the same way as every other
 * provider: a per-invocation {@link CocToolRuntime} registered on the loopback
 * {@link cocToolBridgeServer}, reached as the `coc_llm_tools` Streamable HTTP MCP server.
 * This module keeps the Copilot specifics in one place:
 *
 * - **Server spec** — Copilot's `http` MCP config with a call timeout long
 *   enough for blocking tools (`ask_user`, approval-gated calls).
 * - **Built-in overrides** — a CoC tool with `overridesBuiltInTool` (e.g.
 *   `ask_user`) now arrives through MCP, so the built-in of the same name is
 *   excluded explicitly instead.
 * - **Exclusions** — Copilot matches bare `excludedTools` names against
 *   model-facing names, which for MCP tools carry the server prefix, so CoC
 *   tools named in the caller's `excludedTools` are left out of the bundle.
 * - **Permissions** — Copilot asks with `kind: 'mcp'` for bridged tools, where
 *   native tools ran without asking. Those requests are approved directly, so a
 *   deny-all or read-only policy keeps letting CoC's own tools run.
 */

import type { CopilotSessionConfig as SessionConfig } from './copilot-cli/client';
import { CocToolRuntime } from './llm-tools/coc-tool-runtime';
import { cocToolBridgeServer } from './llm-tools/bridge-server';
import { buildCocLlmToolsHttpMcpConfig, COC_LLM_TOOLS_CALL_TIMEOUT_MS, COC_LLM_TOOLS_MCP_SERVER_NAME } from './llm-tools/mcp-config';
import type { PermissionRequest, Tool } from './types';

type McpServers = NonNullable<SessionConfig['mcpServers']>;

export interface CopilotCocTools {
    /** MCP servers map entry to merge into the session config. */
    mcpServers: McpServers;
    /** Built-in tool patterns to exclude because a CoC tool overrides them. */
    excludedTools: string[];
    /** Unregister the bridge route and dispose the runtime after the turn. */
    cleanup: () => void;
}

/**
 * Register this turn's CoC tools on the bridge and build Copilot's session
 * config pieces. Returns `undefined` when exclusions leave no tool to serve.
 */
export async function registerCopilotCocTools(
    allTools: readonly Tool<any>[],
    options: { sessionId?: string; excludedTools?: readonly string[]; signal?: AbortSignal } = {},
): Promise<CopilotCocTools | undefined> {
    const excluded = new Set(options.excludedTools ?? []);
    const tools = allTools.filter(tool => !excluded.has(tool.name));
    if (tools.length === 0) {return undefined;}
    const runtime = new CocToolRuntime(tools, { sessionId: options.sessionId, signal: options.signal });
    const registration = await cocToolBridgeServer.register(runtime);
    return {
        mcpServers: {
            [COC_LLM_TOOLS_MCP_SERVER_NAME]: {
                type: 'http',
                ...buildCocLlmToolsHttpMcpConfig(registration),
                tools: ['*'],
                timeout: COC_LLM_TOOLS_CALL_TIMEOUT_MS,
            },
        },
        excludedTools: tools.filter(tool => tool.overridesBuiltInTool).map(tool => `builtin:${tool.name}`),
        cleanup: () => {
            registration.unregister();
            runtime.dispose();
        },
    };
}

/**
 * Whether a permission request is for one of CoC's bridged tools. Copilot runs
 * native custom tools without a permission prompt, so these are approved
 * without consulting the caller's handler; CoC's own approval gate still holds
 * a call inside the tool handler when the user asked for that.
 */
export function isCocToolPermissionRequest(request: PermissionRequest): boolean {
    return request.kind === 'mcp' && (request as { serverName?: string }).serverName === COC_LLM_TOOLS_MCP_SERVER_NAME;
}
