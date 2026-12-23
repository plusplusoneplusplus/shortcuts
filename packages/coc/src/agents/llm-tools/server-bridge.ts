/**
 * CoC's tools when `coc-server` serves them (`COC_STORE_OWNER_AGENT_TOOLS=server`,
 * `rust/server/src/agent_tools.rs` in coc-native): a turn's runtime is
 * registered there, and the agent calls that endpoint.
 *
 * A tool whose handler is marked (`servedByCocServer`) runs in
 * `coc-server`, which asks this server only for the operations it cannot answer
 * itself ({@link runServedOperation}). Every other tool runs here
 * ({@link runTurnTool}). A wrapped handler, such as one held for approval,
 * carries no mark, so its tool stays here.
 */

import * as crypto from 'crypto';
import { internalChannel } from '@plusplusoneplusplus/coc-native';
import { getSDKLogger } from '../logger';
import { servedToolOf, type ServedTool } from '../types';
import type { CocToolBridgeRegistration } from './bridge-server';
import type { CocToolRuntime, RuntimeToolResult } from './coc-tool-runtime';

const STORE = 'agent_tools';

/** The turns `coc-server` may call back about, by the name it was given. */
const turns = new Map<string, CocToolRuntime>();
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
    return runtime.listTools().map(tool => ({ ...tool, context: servedTool(runtime, tool.name)?.context() }));
}

function offer(id: string, runtime: CocToolRuntime): { id: string; turn: string; tools: object[] } {
    const turn = crypto.randomUUID();
    runtime.onDispose(() => tell('end', { id, turn }));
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

/**
 * One operation of a tool `coc-server` runs, as the text of `{ ok }` or
 * `{ error }`; `undefined` once the turn has ended.
 */
export async function runServedOperation(turn: string, name: string, request: string): Promise<string | undefined> {
    const runtime = turns.get(turn);
    const binding = runtime && servedTool(runtime, name);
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
