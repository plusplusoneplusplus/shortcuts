/**
 * Factory for `run_tool_script`: the model writes a short JavaScript script
 * that calls CoC tools as async functions, and only the script's return value
 * (plus console output and a per-call summary) comes back into context.
 *
 * The tool is built from the turn's FINAL tool list — after preference
 * filtering and the approval gate — so a script can only reach tools that are
 * enabled for this repo and mode, and gated tools still ask the user. The
 * engine (worker, budget, depth, abort) lives in coc's agent
 * `runToolScript`; this file only adapts it to a CoC tool.
 */

import {
    CocToolRuntime,
    defineTool,
    MAX_CALLS_PER_SCRIPT,
    MAX_IN_FLIGHT_PER_SCRIPT,
    MAX_SCRIPT_DEPTH,
    RUN_TOOL_SCRIPT_TOOL_NAME,
    runToolScript,
    scriptsServedByCocServer,
    toModelPayload,
    type Tool,
    type ToolEvent,
    type ToolInvocation,
} from '../../agents';
import { llmToolDefinition } from '@plusplusoneplusplus/coc-native';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { createMcpScriptTools, type McpScriptScope } from './mcp-script-tools';

export interface RunToolScriptToolDeps {
    /** The scriptable tools of this turn (already filtered and approval-gated). */
    tools: Tool<any>[];
    workspaceId?: string;
    processId?: string;
    /** Turn abort signal; combined with the invocation's own signal. */
    signal?: AbortSignal;
    /** Receives inner-call events so the timeline nests them under the script. */
    onNestedToolEvent?: (event: ToolEvent) => void;
    /** The turn's MCP clients; adds `mcp_list_tools` / `mcp_call` when it has servers. */
    mcp?: McpScriptScope;
    /** Applies the turn's approval gate to the MCP pair. */
    gateMcpTools?: (tools: Tool<any>[]) => Tool<any>[];
}

interface RunToolScriptArgs {
    code?: unknown;
}

export function createRunToolScriptTool(deps: RunToolScriptToolDeps) {
    const mcpServerNames = deps.mcp?.serverNames() ?? [];
    const mcpTools = mcpServerNames.length > 0 ? createMcpScriptTools(deps.mcp!) : [];
    const gatedMcpTools = deps.gateMcpTools?.(mcpTools) ?? mcpTools;
    const scriptTools = [...deps.tools, ...gatedMcpTools];
    const tool = defineTool<RunToolScriptArgs>(RUN_TOOL_SCRIPT_TOOL_NAME, {
        ...llmToolDefinition(RUN_TOOL_SCRIPT_TOOL_NAME, {
            toolNames: scriptTools.map(t => t.name),
            mcpServers: mcpServerNames,
            limits: { calls: MAX_CALLS_PER_SCRIPT, inFlight: MAX_IN_FLIGHT_PER_SCRIPT, depth: MAX_SCRIPT_DEPTH },
        }),
        handler: async (args: RunToolScriptArgs, invocation?: ToolInvocation) => {
            if (typeof args?.code !== 'string' || !args.code.trim()) {
                return { textResultForLlm: 'run_tool_script needs a non-empty `code` string.', resultType: 'failure' };
            }
            const signals = [deps.signal, invocation?.signal].filter((s): s is AbortSignal => !!s);
            const runtime = new CocToolRuntime(scriptTools, {
                sessionId: invocation?.sessionId, workspaceId: deps.workspaceId, processId: deps.processId,
            });
            const started = Date.now();
            try {
                const run = await runToolScript({
                    code: args.code,
                    runtime,
                    scriptToolCallId: invocation?.toolCallId ?? '',
                    depth: 1,
                    signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
                    onToolEvent: deps.onNestedToolEvent,
                });
                getLogger().info(LogCategory.AI,
                    `[run_tool_script] workspace=${deps.workspaceId ?? '-'} process=${deps.processId ?? '-'} depth=1 `
                    + `calls=${run.callCount} outcome=${run.ok ? 'ok' : run.error?.code ?? run.error?.name ?? 'error'} `
                    + `durationMs=${Date.now() - started}`);
                const text = JSON.stringify(toModelPayload(run));
                return run.ok ? text : { textResultForLlm: text, resultType: 'failure' };
            } finally {
                runtime.dispose();
            }
        },
    });
    return { tool: scriptsServedByCocServer(tool, scriptTools), mcpTools: gatedMcpTools };
}
