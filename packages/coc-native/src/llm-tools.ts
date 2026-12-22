/**
 * The LLM tools of coc's chat sessions, run natively (`rust/core/src/llm_tools/`):
 * what the model reads about each tool, and what a call does. Was coc's
 * `server/llm-tools`. A call reaches the server's stores and services through
 * the `host` operations the caller passes; the Rust module lists which ones
 * each tool uses.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** Server operations by name, called with positional arguments. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type LlmToolHost = Record<string, (...args: any[]) => unknown>;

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
}

let cached: NativeLlmToolsAddon | undefined;

/** Required LLM tools capability; a missing or stale addon is a hard error. */
export function loadNativeLlmTools(): NativeLlmToolsAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Partial<NativeLlmToolsAddon> | null;
    if (addon && typeof addon.runLlmTool === 'function' && typeof addon.runLlmToolSync === 'function'
        && typeof addon.llmToolDefinitionJson === 'function') {
        return (cached = addon as NativeLlmToolsAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the LLM tools capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** What the model reads about a tool. `options` fills in the parts that depend on the turn. */
export function llmToolDefinition(tool: string, options: object = {}): LlmToolDefinition {
    const definition = loadNativeLlmTools().llmToolDefinitionJson(tool, JSON.stringify(options));
    if (!definition) throw new Error(`no native definition for LLM tool ${tool}`);
    return JSON.parse(definition) as LlmToolDefinition;
}

/** Errors the host raised during one call, so the original can be rethrown. */
class HostErrors {
    private readonly errors: unknown[] = [];

    envelope(error: unknown): string {
        const id = this.errors.push(error) - 1;
        const { message, name } = error instanceof Error ? error : { message: String(error), name: undefined };
        return JSON.stringify({ error: { message, name, id } });
    }

    settle<T>(text: string): T {
        const { ok, error } = JSON.parse(text) as { ok?: T; error?: { message: string; id?: number } };
        if (!error) return ok as T;
        throw error.id === undefined ? new Error(error.message) : this.errors[error.id];
    }
}

function callHost(host: LlmToolHost, request: string): unknown {
    const { op, args } = JSON.parse(request) as { op: string; args: unknown[] };
    const operation = host[op];
    if (!operation) throw new Error(`LLM tool host has no operation ${op}`);
    return operation(...args);
}

const json = (value: unknown): string => JSON.stringify(value) ?? 'null';

/**
 * Run a tool with the model's `args`. `context` is what the server binds, such
 * as `processId` and `nowMs`. An error a host operation raised comes back as
 * the same object unless the tool turns it into a result.
 */
export async function runLlmTool<T>(tool: string, args: unknown, context: object = {}, host: LlmToolHost = {}): Promise<T> {
    const errors = new HostErrors();
    return errors.settle<T>(await loadNativeLlmTools().runLlmTool(tool, json(args), json(context), async request => {
        try {
            return JSON.stringify({ ok: await callHost(host, request) });
        } catch (error) {
            return errors.envelope(error);
        }
    }));
}

/**
 * {@link runLlmTool} to the end on this thread, for hosts whose operations are
 * all synchronous: nothing else runs between a read and its write.
 */
export function runLlmToolSync<T>(tool: string, args: unknown, context: object = {}, host: LlmToolHost = {}): T {
    const errors = new HostErrors();
    return errors.settle<T>(loadNativeLlmTools().runLlmToolSync(tool, json(args), json(context), request => {
        try {
            return JSON.stringify({ ok: callHost(host, request) });
        } catch (error) {
            return errors.envelope(error);
        }
    }));
}
