/**
 * The LLM tools of coc's chat sessions, run natively (`rust/core/src/llm_tools/`):
 * what the model reads about each tool, and what a call does. Was coc's
 * `server/llm-tools`. A call reaches the server's stores and services through
 * the `host` operations the caller passes; the Rust module lists which ones
 * each tool uses.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { callWithHost, callWithHostSync, type NativeHost } from './native-host';

/** Server operations by name, called with positional arguments. */
export type LlmToolHost = NativeHost;

export interface LlmToolDefinition {
    /** Absent where the server words it itself (the remote server tools). */
    description?: string;
    /** The JSON schema of the tool's input. */
    parameters: Record<string, unknown>;
}

/** The slice of the addon this capability needs. */
export interface NativeLlmToolsAddon {
    runLlmTool: typeof Bindings.runLlmTool;
    runLlmToolSync: typeof Bindings.runLlmToolSync;
    llmToolDefinitionJson: typeof Bindings.llmToolDefinitionJson;
    toolScriptWorkerSource: typeof Bindings.toolScriptWorkerSource;
}

let cached: NativeLlmToolsAddon | undefined;

/** Required LLM tools capability; a missing or stale addon is a hard error. */
export function loadNativeLlmTools(): NativeLlmToolsAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Partial<NativeLlmToolsAddon> | null;
    if (addon && typeof addon.runLlmTool === 'function' && typeof addon.runLlmToolSync === 'function'
        && typeof addon.llmToolDefinitionJson === 'function'
        && typeof addon.toolScriptWorkerSource === 'function') {
        return (cached = addon as NativeLlmToolsAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the LLM tools capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** The program a `run_tool_script` script runs inside (`rust/core/src/tool_script/worker.js`), for a worker thread. */
export function toolScriptWorkerSource(): string {
    return loadNativeLlmTools().toolScriptWorkerSource();
}

/** What the model reads about a tool. `options` fills in the parts that depend on the turn. */
export function llmToolDefinition(tool: string, options: object = {}): LlmToolDefinition {
    const definition = loadNativeLlmTools().llmToolDefinitionJson(tool, JSON.stringify(options));
    if (!definition) throw new Error(`no native definition for LLM tool ${tool}`);
    return JSON.parse(definition) as LlmToolDefinition;
}

/**
 * Run a tool with the model's `args`. `context` is what the server binds, such
 * as `processId` and `nowMs`. An error a host operation raised comes back as
 * the same object unless the tool turns it into a result.
 */
export function runLlmTool<T>(tool: string, args: unknown, context: object = {}, host: LlmToolHost = {}): Promise<T> {
    return callWithHost<T>(host, (toJson, callHost) =>
        loadNativeLlmTools().runLlmTool(tool, toJson(args), toJson(context), callHost));
}

/**
 * {@link runLlmTool} to the end on this thread, for hosts whose operations are
 * all synchronous: nothing else runs between a read and its write.
 */
export function runLlmToolSync<T>(tool: string, args: unknown, context: object = {}, host: LlmToolHost = {}): T {
    return callWithHostSync<T>(host, (toJson, callHost) =>
        loadNativeLlmTools().runLlmToolSync(tool, toJson(args), toJson(context), callHost));
}
