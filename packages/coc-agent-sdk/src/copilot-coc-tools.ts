/**
 * Copilot wiring for CoC's own LLM tools over MCP.
 *
 * Copilot receives the per-turn CoC tool bundle the same way as every other
 * provider: a per-invocation {@link CocToolRuntime} registered on the loopback
 * {@link cocToolBridgeServer}, exposed as the `coc_llm_tools` stdio MCP server.
 * This module keeps the Copilot specifics in one place:
 *
 * - **Server spec** — Copilot's `local` MCP config with a call timeout long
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

import type { SessionConfig } from '@github/copilot-sdk';
import { CocToolRuntime } from './llm-tools/coc-tool-runtime';
import { cocToolBridgeServer } from './llm-tools/bridge-server';
import { buildCocLlmToolsMcpConfig, COC_LLM_TOOLS_MCP_SERVER_NAME } from './llm-tools/mcp-config';
import type { PermissionRequest, Tool } from './types';

/**
 * Per-call timeout for the CoC tool server. Blocking tools wait on the user, so
 * this is the largest delay a Node timer accepts (~24.8 days); a larger value
 * would overflow to an immediate timeout.
 */
export const COPILOT_COC_TOOLS_TIMEOUT_MS = 2 ** 31 - 1;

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
    options: { sessionId?: string; excludedTools?: readonly string[] } = {},
): Promise<CopilotCocTools | undefined> {
    const excluded = new Set(options.excludedTools ?? []);
    const tools = allTools.filter(tool => !excluded.has(tool.name));
    if (tools.length === 0) {return undefined;}
    const runtime = new CocToolRuntime(tools, { sessionId: options.sessionId });
    const registration = await cocToolBridgeServer.register(runtime);
    const config = buildCocLlmToolsMcpConfig({ endpoint: registration.endpoint, token: registration.token });
    return {
        mcpServers: {
            [COC_LLM_TOOLS_MCP_SERVER_NAME]: {
                type: 'local',
                command: config.command,
                args: config.args,
                env: config.env,
                tools: ['*'],
                timeout: COPILOT_COC_TOOLS_TIMEOUT_MS,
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
