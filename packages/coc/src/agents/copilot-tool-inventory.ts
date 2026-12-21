import type { CopilotCliSession as CopilotSession } from './copilot-cli/client';
import { bareCocLlmToolName, COC_LLM_TOOLS_MCP_SERVER_NAME } from './llm-tools/mcp-config';
import { createRuntimeToolInventory, unavailableToolInventory, type RuntimeToolInventory } from './tool-inventory';

/**
 * How long to wait for the session's tool catalog. `initializeAndValidate` resolves only
 * once every MCP server has connected or been given up on, and the Copilot runtime itself
 * waits up to 60 s for that before the first model call. Waiting slightly longer than
 * the runtime adds no latency to the turn, while a shorter cap reported the whole catalog
 * as unavailable whenever an MCP server was slow to start (typically the first turns).
 */
export const COPILOT_TOOL_INVENTORY_TIMEOUT_MS = 65_000;

/** Read the active session catalog, never the client-wide built-in catalog or MCP configuration. */
export async function captureCopilotToolInventory(
    session: CopilotSession,
    signal?: AbortSignal,
    timeoutMs = COPILOT_TOOL_INVENTORY_TIMEOUT_MS,
): Promise<RuntimeToolInventory> {
    const rpc = session.rpc?.tools;
    if (!rpc?.initializeAndValidate || !rpc?.getCurrentMetadata || signal?.aborted) return unavailableToolInventory('copilot');
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let stopped = false;
    try {
        const cancelled = new Promise<never>((_, reject) => {
            timer = setTimeout(() => { stopped = true; reject(new Error('Inventory discovery timeout')); }, timeoutMs);
            onAbort = () => { stopped = true; reject(new Error('Inventory discovery aborted')); };
            signal?.addEventListener('abort', onAbort, { once: true });
        });
        const metadata = await Promise.race([
            (async () => {
                await rpc.initializeAndValidate();
                if (stopped || signal?.aborted) throw new Error('Inventory discovery aborted');
                return rpc.getCurrentMetadata() as Promise<{ tools?: Array<{ name: string; description?: string; mcpServerName?: string; mcpToolName?: string; input_schema?: Record<string, unknown> }> }>;
            })(),
            cancelled,
        ]);
        if (!Array.isArray(metadata?.tools) || signal?.aborted) return unavailableToolInventory('copilot');
        return createRuntimeToolInventory('copilot', metadata.tools.map(tool => {
            // CoC tools arrive through the coc_llm_tools MCP server; list them by bare name.
            const isCoc = tool.mcpServerName === COC_LLM_TOOLS_MCP_SERVER_NAME;
            return {
                name: bareCocLlmToolName(tool.name, tool.mcpServerName, tool.mcpToolName),
                source: isCoc ? 'coc' as const : tool.mcpServerName ? 'mcp' as const : 'builtin' as const,
                ...(tool.mcpServerName && !isCoc ? { serverName: tool.mcpServerName } : {}),
                description: tool.description,
                ...(tool.input_schema !== undefined ? { inputSchema: tool.input_schema } : {}),
            };
        }), [
            { source: 'builtin', status: 'complete' },
            { source: 'coc', status: 'complete' },
            // Metadata describes initialized callable tools, but does not prove
            // that every MCP server finished discovery or authentication.
            { source: 'mcp', status: 'partial', reason: 'Initialized MCP tools are shown; the runtime does not confirm discovery completeness.' },
        ]);
    } catch {
        // Provider errors may contain credentials or commands. Use fixed copy.
        return unavailableToolInventory('copilot');
    } finally {
        if (timer) clearTimeout(timer);
        if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
}
