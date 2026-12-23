/**
 * Chat tools whose definition and behaviour are native (coc-native's
 * `rust/core/src/llm_tools`). This side only binds a tool to its turn: the
 * context the model may not choose and the server operations it calls.
 */

import { internalChannel, llmToolDefinition, runLlmTool, runLlmToolSync, storeOwner, type LlmToolHost } from '@plusplusoneplusplus/coc-native';
import { defineTool, servedByCocServer, type Tool, type ToolInvocation } from '../../agents/types';

export interface NativeToolBinding {
    /** Server operations the tool calls, by the names its Rust module lists. */
    host?: LlmToolHost;
    /** Values the server binds, such as `processId`; read on every call (`invocation` is set for a tool's). */
    context?: (invocation?: ToolInvocation) => object;
    /** Time of the call; defaults to the clock. */
    now?: () => Date;
    /** Operations bound to one call, such as those that follow its abort signal. */
    invocationHost?: (invocation: ToolInvocation) => LlmToolHost;
    /** Fills in the parts of the definition that depend on the turn. */
    options?: object;
    /** For the tools whose description the server words itself. */
    description?: string;
    /** Which calls run to the end without yielding; every host operation they make must be synchronous. Default none. */
    sync?: boolean | ((args: any) => boolean);
    /**
     * `coc-server` runs the tool itself when it serves the agents' tools; `rust/server/src/agent_tools.rs`
     * lists the operations it answers, and asks this binding for the others. The context is read once per turn.
     */
    served?: boolean;
}

/** Run a tool, or an operation the server shares with one (a dotted name). */
export function callNativeTool<T>(name: string, args: unknown, { host, context, now }: NativeToolBinding = {}): Promise<T> {
    return runLlmTool<T>(name, args, { nowMs: (now?.() ?? new Date()).getTime(), ...context?.() }, host);
}

/**
 * {@link callNativeTool} for an operation that must not overlap with a tool
 * `coc-server` runs: it runs there too then.
 */
export async function callServedOperation<T>(name: string, args: object, binding: NativeToolBinding): Promise<T> {
    if (storeOwner('agent_tools') !== 'server') {return callNativeTool<T>(name, args, binding);}
    const context = { ...(binding.now ? { nowMs: binding.now().getTime() } : {}), ...binding.context?.() };
    const answer = await internalChannel().call<{ ok?: string | null; error?: string }>('agent_tools', 'run', { tool: name, args, context });
    if (answer.error !== undefined) {throw new Error(answer.error);}
    return (typeof answer.ok === 'string' ? JSON.parse(answer.ok) : undefined) as T;
}

/** {@link callNativeTool} to its end on this thread. */
export function callNativeToolSync<T>(name: string, args: unknown, { host, context, now }: NativeToolBinding = {}): T {
    return runLlmToolSync<T>(name, args, { nowMs: (now?.() ?? new Date()).getTime(), ...context?.() }, host);
}

export function nativeTool<TArgs>(name: string, binding: NativeToolBinding = {}): Tool<TArgs> {
    const tool = defineTool<TArgs>(name, {
        ...llmToolDefinition(name, binding.options),
        ...(binding.description === undefined ? {} : { description: binding.description }),
        handler: async (args, invocation) => {
            const sync = typeof binding.sync === 'function' ? binding.sync(args) : binding.sync;
            return (sync ? callNativeToolSync : callNativeTool)<unknown>(name, args, {
                ...binding,
                context: () => binding.context?.(invocation) ?? {},
                host: { ...binding.host, ...binding.invocationHost?.(invocation) },
            });
        },
    });
    return binding.served ? servedByCocServer(tool, {
        context: () => binding.context?.() ?? {},
        host: invocation => ({ ...binding.host, ...binding.invocationHost?.(invocation) }),
    }) : tool;
}
