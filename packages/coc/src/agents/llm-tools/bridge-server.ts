/**
 * CocToolBridgeServer — the loopback MCP server agents reach CoC's LLM tools
 * through. The server runs natively (coc-native `NativeCocToolBridgeServer`,
 * `rust/core/src/mcp_bridge`); this wrapper registers per-turn
 * {@link CocToolRuntime}s with it:
 *
 *   POST /list  { }                       → { tools: RuntimeToolDescriptor[] }
 *   POST /call  { name, arguments }        → RuntimeToolResult ({ content, isError })
 *   POST /mcp   JSON-RPC message           → MCP Streamable HTTP endpoint (stateless)
 *
 * `/mcp` answers `tools/call` as an SSE stream with a keep-alive comment every
 * {@link MCP_HEARTBEAT_MS} until the result is ready; nothing times out, so
 * blocking tools such as `ask_user` wait for the user.
 *
 * Each registration gets a random bearer token. The server binds lazily on the
 * first registration and stops when the last one is removed — no idle server,
 * no session caching. Loopback only, token-gated.
 *
 * With `COC_STORE_OWNER_AGENT_TOOLS=server` the endpoint is `coc-server`'s
 * instead, and this server is never started (`server-bridge.ts`).
 */

import { NativeCocToolBridgeServer, storeOwner, type CocToolBridgeRequest } from '@plusplusoneplusplus/coc-native';
import { getSDKLogger } from '../logger';
import type { CocToolRuntime } from './coc-tool-runtime';
import { registerWithCocServer, serverBridgeCount, serverBridgeEndpoint } from './server-bridge';

/** Handle returned from {@link CocToolBridgeServer.register}. */
export interface CocToolBridgeRegistration {
    /** Bearer token the bridge must present on every request. */
    token: string;
    /** Base endpoint URL (e.g. `http://127.0.0.1:54321`). */
    endpoint: string;
    /** Streamable HTTP MCP endpoint (`<endpoint>/mcp`); send `token` as a bearer header. */
    mcpUrl: string;
    /** Remove this runtime and tear the server down if it was the last one. */
    unregister: () => void;
    /**
     * Point this registration's token at another runtime. A long-lived provider
     * session keeps one MCP URL + token across turns and swaps in each turn's
     * runtime, before the turn starts. No-op once unregistered.
     */
    replace: (runtime: CocToolRuntime) => Promise<void>;
}

/** Interval of SSE keep-alive comments while a `/mcp` tools/call is pending. */
export const MCP_HEARTBEAT_MS = 15_000;

export class CocToolBridgeServer {
    private native: NativeCocToolBridgeServer | undefined;

    /** @param mcpHeartbeatMs SSE keep-alive interval for pending `/mcp` tool calls. */
    constructor(private readonly mcpHeartbeatMs = MCP_HEARTBEAT_MS) {}

    /** Number of currently registered runtimes. */
    public get activeCount(): number {
        return this.native?.activeCount ?? serverBridgeCount();
    }

    /** Base endpoint while the server is listening, otherwise `null`. */
    public get endpoint(): string | null {
        return this.native?.endpoint ?? serverBridgeEndpoint();
    }

    /**
     * Register a per-invocation runtime, starting the loopback server if needed.
     * Returns the endpoint + token to embed in the bridge MCP config, and an
     * `unregister()` to call when the turn completes or aborts.
     */
    public async register(runtime: CocToolRuntime): Promise<CocToolBridgeRegistration> {
        if (storeOwner('agent_tools') === 'server') {return registerWithCocServer(runtime);}
        this.native ??= new NativeCocToolBridgeServer(this.mcpHeartbeatMs);
        const native = this.native;
        let current: CocToolRuntime | undefined = runtime;
        const registration = await native.register(async (request: CocToolBridgeRequest) => {
            const target = current;
            if (!target) throw new Error('CoC tool runtime was unregistered');
            if (request.op === 'list') return { tools: target.listTools() };
            return target.callTool(request.name, request.arguments ?? {});
        });
        getSDKLogger().debug({ activeCount: native.activeCount, endpoint: registration.endpoint }, '[CocToolBridge] runtime registered');
        return {
            token: registration.token,
            endpoint: registration.endpoint,
            mcpUrl: registration.mcpUrl,
            unregister: () => {
                if (!current) return;
                current = undefined;
                native.unregister(registration.token);
                getSDKLogger().debug({ activeCount: native.activeCount }, '[CocToolBridge] runtime unregistered');
            },
            replace: async (next) => {
                if (current) current = next;
            },
        };
    }

    /** Force-stop the server and drop all runtimes (test/teardown helper). */
    public closeAll(): void {
        this.native?.closeAll();
    }
}

/** Process-wide shared bridge server, reference-counted by active registrations. */
export const cocToolBridgeServer = new CocToolBridgeServer();
