/**
 * CoC's tools when `coc-server` serves them (`COC_STORE_OWNER_AGENT_TOOLS=server`,
 * `rust/server/src/agent_tools.rs` in coc-native): a turn's runtime is
 * registered there, and the agent calls that endpoint.
 *
 * A tool whose handler is marked (`servedByCocServer`) runs in
 * `coc-server`, which asks this server only for the operations it cannot answer
 * itself ({@link runServedOperation}). Every other tool runs here
 * ({@link runTurnTool}). A marked tool the user has to approve is settled here
 * before `coc-server` runs it ({@link settleTurnTool}). A turn that runs in `coc-server` also
 * has its tool scripts run there (`COC_STORE_OWNER_TOOL_SCRIPTS=server`,
 * {@link serveRustTurn}); the calls of a script that are answered here come one
 * by one ({@link runScriptCall}).
 */

import * as crypto from 'crypto';
import { internalChannel, storeOwner } from '@plusplusoneplusplus/coc-native';
import { getSDKLogger } from '../logger';
import { approvalOf, scriptToolsOf, servedToolOf, type ServedTool, type Tool } from '../types';
import type { CocToolBridgeRegistration } from './bridge-server';
import { CocToolRuntime, errorResult, normalizeToolResult, type RuntimeToolResult } from './coc-tool-runtime';
import { ELECTRON_RUN_AS_NODE_ENV } from './mcp-config';
import { RUN_TOOL_SCRIPT_TOOL_NAME } from './tool-script-runner';

const STORE = 'agent_tools';

/** The turns `coc-server` may call back about, by the name it was given. */
const turns = new Map<string, CocToolRuntime>();
/** What the scripts of a turn that runs in `coc-server` may call, by the same name. */
const scriptTurns = new Map<string, CocToolRuntime>();
let endpoint: string | null = null;
let registrations = 0;

/** Base URL agents reach the tools on while a turn is registered, else `null`. */
export const serverBridgeEndpoint = (): string | null => endpoint;
/** Number of registrations. */
export const serverBridgeCount = (): number => registrations;

/** Answer `coc-server`'s calls about `turn` until its runtime is disposed. Returns the tools as `coc-server` takes them. */
export function serveTurn(turn: string, runtime: CocToolRuntime): object[] {
    turns.set(turn, runtime);
    runtime.onDispose(() => turns.delete(turn));
    return described(runtime);
}

const described = (runtime: CocToolRuntime): object[] =>
    runtime.listTools().map(tool => ({
        ...tool, context: servedTool(runtime, tool.name)?.context(), approval: approvalOf(runtime.tool(tool.name)!) !== undefined,
    }));

/** {@link serveTurn} for a turn of `chat` that `coc-server` runs, its tool scripts included. */
export function serveRustTurn(turn: string, chat: string, runtime: CocToolRuntime): object[] {
    const tools = serveTurn(turn, runtime);
    const script = runtime.tool(RUN_TOOL_SCRIPT_TOOL_NAME);
    const callable = script && scriptToolsOf(script);
    if (!callable || storeOwner('tool_scripts') !== 'server') {return tools;}
    const scriptRuntime = new CocToolRuntime(callable, runtime.context);
    scriptTurns.set(turn, scriptRuntime);
    runtime.onDispose(() => {
        scriptTurns.delete(turn);
        scriptRuntime.dispose();
    });
    const scripts = { chat, node: process.execPath, env: { [ELECTRON_RUN_AS_NODE_ENV]: '1' }, tools: described(scriptRuntime) };
    return tools.map(tool => 'name' in tool && tool.name === RUN_TOOL_SCRIPT_TOOL_NAME ? { ...tool, scripts } : tool);
}

function offer(id: string, runtime: CocToolRuntime): { id: string; turn: string; tools: object[] } {
    const turn = crypto.randomUUID();
    const end = () => tell('end', { id, turn });
    runtime.onDispose(end);
    // A stopped agent may wait for its call, so that must not wait for the turn's end.
    runtime.context.signal?.addEventListener('abort', end, { once: true });
    return { id, turn, tools: serveTurn(turn, runtime) };
}

/** A call whose answer nobody waits for. */
function tell(op: string, body: object): void {
    internalChannel().call(STORE, op, body).catch(error => {
        getSDKLogger().warn({ err: error }, `[CocToolBridge] coc-server did not take ${op}`);
    });
}

function servedTool(runtime: CocToolRuntime, name: string): ServedTool | undefined {
    const tool = runtime.tool(name);
    return tool && servedToolOf(tool);
}

export async function registerWithCocServer(runtime: CocToolRuntime): Promise<CocToolBridgeRegistration> {
    const id = crypto.randomUUID();
    const offered = offer(id, runtime);
    const made = await internalChannel().call<{ token: string; endpoint: string; mcpUrl: string }>(STORE, 'register', offered)
        .catch(error => { turns.delete(offered.turn); throw error; });
    endpoint = made.endpoint;
    registrations++;
    let current = true;
    return {
        ...made,
        unregister: () => {
            if (!current) {return;}
            current = false;
            if (--registrations === 0) {endpoint = null;}
            tell('unregister', { id });
        },
        replace: async next => {
            if (current) {await internalChannel().call(STORE, 'replace', offer(id, next));}
        },
    };
}

/** Run one of a turn's tools for `coc-server`; `undefined` once the turn has ended. */
export async function runTurnTool(turn: string, name: string, args: unknown): Promise<RuntimeToolResult | undefined> {
    return turns.get(turn)?.callTool(name, args ?? {});
}

/** The tool `coc-server` runs for a turn; one that only scripts may call is not among the turn's own. */
function toolOfTurn(turn: string, name: string): Tool<any> | undefined {
    return turns.get(turn)?.tool(name) ?? scriptTurns.get(turn)?.tool(name);
}

/**
 * Settle whether `coc-server` may run a call that needs the user's approval, as
 * late as the user takes: `{ allowed: true }`, or the result to answer instead.
 */
export async function settleTurnTool(turn: string, id: string | undefined, name: string, args: unknown): Promise<{ allowed: true } | RuntimeToolResult> {
    const runtime = turns.get(turn);
    const tool = toolOfTurn(turn, name);
    const approval = tool && approvalOf(tool);
    const ended = errorResult(`The turn has ended; cannot call tool "${name}"`);
    if (!runtime || !approval) {return ended;}
    try {
        const refusal = await approval(args ?? {}, runtime.invocation(name, args ?? {}, { toolCallId: id }));
        if (refusal) {return normalizeToolResult(refusal);}
        return turns.get(turn) === runtime ? { allowed: true } : ended;
    } catch (error) {
        return errorResult(error instanceof Error ? error.message : String(error));
    }
}

/** Run one call of a turn's script for `coc-server`; `signal` ends it with its script. */
export async function runScriptCall(turn: string, id: string, name: string, args: unknown, signal: AbortSignal): Promise<RuntimeToolResult> {
    return await scriptTurns.get(turn)?.callTool(name, args ?? {}, { signal, toolCallId: id })
        ?? errorResult(`The turn has ended; cannot call tool "${name}"`);
}

/**
 * One operation of a tool `coc-server` runs, as the text of `{ ok }` or
 * `{ error }`; `undefined` once the turn has ended.
 */
export async function runServedOperation(turn: string, name: string, request: string): Promise<string | undefined> {
    const runtime = turns.get(turn);
    const tool = toolOfTurn(turn, name);
    const binding = tool && servedToolOf(tool);
    if (!runtime || !binding) {return undefined;}
    const { op, args } = JSON.parse(request) as { op: string; args: unknown[] };
    try {
        const run = binding.host(runtime.invocation(name, undefined))[op];
        if (!run) {throw new Error(`${name} has no operation ${op}`);}
        return JSON.stringify({ ok: await run(...args) });
    } catch (error) {
        const { message, name: kind } = error instanceof Error ? error : new Error(String(error));
        return JSON.stringify({ error: { message, name: kind } });
    }
}
