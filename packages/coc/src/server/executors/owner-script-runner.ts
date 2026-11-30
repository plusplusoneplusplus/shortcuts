/**
 * Owner-bound tool scripts: run a `run_tool_script`-style script with the tools
 * a chat would have on an unattended turn, without starting a provider turn.
 *
 * Shared by Sentinel job gates (`job-gate-owner-runner.ts`) and the canvas
 * extension tool-script bridge (`canvas/owner-tool-script-service.ts`). The tool context is
 * built with `unattendedScript: true`: no `ask_user`, approval-gated tools are
 * denied, and only the CoC handlers in the context execute. With
 * `features.toolScriptingMcp` the script also gets `mcp_list_tools` / `mcp_call`
 * over the owner workspace's MCP servers; those clients live for one run.
 */

import {
    CocToolRuntime,
    RUN_TOOL_SCRIPT_TOOL_NAME,
    runToolScript,
    type ToolScriptRunResult,
} from '@plusplusoneplusplus/coc-agent-sdk';
import { buildChatTurnContext, type ChatTurnContextInput } from './chat-turn-context-builder';
import { readApprovalRequiredLlmTools } from '../preferences-handler';
import { isExtensionScriptTool } from '../canvas-extensions/script-tools';

/** Host-owned operations use the same owner resolution and policy as scripts. */
export type OwnerToolOperation =
    | { kind: 'list' }
    | { kind: 'execute'; name: string; arguments: Record<string, unknown> };

/** The owner chat's resolved capabilities. The runner adds the unattended settings. */
export interface OwnerScriptTools extends Omit<ChatTurnContextInput,
    'askUser' | 'unattendedScript' | 'query' | 'browserActivation' | 'browserSignal'> {
    dataDir: string;
    workspaceId: string;
    processId: string;
}

/** One owner-bound script or direct tool operation, as the queue runtime receives it. */
export interface OwnerScriptRequest {
    workspaceId: string;
    processId: string;
    code: string;
    state?: unknown;
    /** Tool names the script may call. Every other tool, and nested scripts, are left out. */
    allowTools: readonly string[];
    signal?: AbortSignal;
    /** Exclude the optional MCP pair for strictly declared extension tools. */
    includeMcpTools?: boolean;
    /** Preserve complete result envelopes for host-owned extension calls. */
    completeMcpResults?: boolean;
    toolOperation?: OwnerToolOperation;
}

/** Owner-scoped script execution supplied by the queue runtime. */
export type OwnerScriptRunner = (request: OwnerScriptRequest) => Promise<ToolScriptRunResult>;

/** The owner chat is missing, of the wrong kind, or not in the requested workspace. */
export class OwnerScriptUnavailableError extends Error {
    readonly code = 'no-owner';
    constructor(message = 'Script owner chat is unavailable') {
        super(message);
        this.name = 'OwnerScriptUnavailableError';
    }
}

/**
 * Build the owner's unattended tool runtime, run `body`, and dispose both.
 * `allowNestedScripts` is true only when the owner's `run_tool_script` tool is
 * in the runtime and not approval-gated.
 */
export async function withOwnerToolRuntime<T>(
    ownerTools: OwnerScriptTools,
    signal: AbortSignal | undefined,
    body: (runtime: CocToolRuntime, allowNestedScripts: boolean) => Promise<T>,
    allowTools?: readonly string[],
    includeMcpTools = true,
    completeMcpResults = false,
): Promise<T> {
    signal?.throwIfAborted();
    const context = await buildChatTurnContext({
        ...ownerTools,
        unattendedScript: true,
        askUser: undefined,
        query: undefined,
        browserActivation: false,
        browserSignal: signal,
        completeMcpResults,
    });
    let runtime: CocToolRuntime | undefined;
    try {
        signal?.throwIfAborted();
        const allowed = allowTools ? new Set(allowTools) : undefined;
        // The MCP pair is not a registered LLM tool, so `allowTools` cannot name
        // it; its own approval gate (unattended: deny unless opted out) applies.
        const tools = [
            ...(allowed
                ? context.tools.filter(tool => tool.name !== RUN_TOOL_SCRIPT_TOOL_NAME && allowed.has(tool.name))
                : context.tools),
            ...(includeMcpTools ? context.scriptMcpTools ?? [] : []),
        ];
        const allowNestedScripts = tools.some(tool => tool.name === RUN_TOOL_SCRIPT_TOOL_NAME)
            && !readApprovalRequiredLlmTools(ownerTools.dataDir, ownerTools.workspaceId)
                .includes(RUN_TOOL_SCRIPT_TOOL_NAME);
        runtime = new CocToolRuntime(tools, {
            workspaceId: ownerTools.workspaceId, processId: ownerTools.processId,
        });
        return await body(runtime, allowNestedScripts);
    } finally {
        runtime?.dispose();
        context.dispose();
    }
}

/**
 * Run one script with the owner's tools narrowed to `allowTools`. Nested
 * scripts are always off and the result must be JSON. Returns the engine's
 * full outcome (result, logs, call count); never starts a provider turn.
 * Host-owned tool operations use the same runtime without starting a script worker.
 */
export function runScriptWithOwnerTools(options: {
    ownerTools: OwnerScriptTools;
    code: string;
    state?: unknown;
    allowTools: readonly string[];
    signal?: AbortSignal;
    includeMcpTools?: boolean;
    completeMcpResults?: boolean;
    toolOperation?: OwnerToolOperation;
}): Promise<ToolScriptRunResult> {
    if (options.toolOperation) {
        const operation = options.toolOperation;
        return withOwnerToolRuntime(options.ownerTools, options.signal, async runtime => {
            if (operation.kind === 'execute' && !isExtensionScriptTool(operation.name)
                && !(options.includeMcpTools && options.completeMcpResults
                    && ['mcp_list_tools', 'mcp_call'].includes(operation.name))) {
                throw new Error(`Extension tool is unavailable: ${operation.name}`);
            }
            const result = operation.kind === 'list'
                ? runtime.listTools(true).filter(tool => isExtensionScriptTool(tool.name))
                : await runtime.executeTool(operation.name, operation.arguments, { signal: options.signal });
            options.signal?.throwIfAborted();
            return { ok: true, result, logs: [], calls: [], callCount: operation.kind === 'list' ? 0 : 1 };
        }, operation.kind === 'list' ? undefined : options.allowTools,
        options.includeMcpTools, options.completeMcpResults);
    }
    return withOwnerToolRuntime(options.ownerTools, options.signal, runtime => runToolScript({
        code: options.code,
        ...(options.state === undefined ? {} : { state: options.state }),
        requireJsonResult: true,
        allowNestedScripts: false,
        runtime,
        scriptToolCallId: '',
        depth: 1,
        signal: options.signal,
    }), options.allowTools, options.includeMcpTools, options.completeMcpResults);
}
