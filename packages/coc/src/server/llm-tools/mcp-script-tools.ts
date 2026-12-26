/**
 * MCP access for `run_tool_script`: `coc-server` opens its own MCP client
 * connections to the servers a turn resolved ({@link FrontMcpScope}), and
 * scripts get them as two generic tools, `mcp_list_tools` and `mcp_call`.
 * Which servers and tools a script may use is decided here.
 *
 * One {@link McpScriptScope} has the clients of one chat turn (or one
 * non-chat script run). Clients connect lazily on a server's first use, are
 * shared by every script in the scope, and are all closed by `close()` —
 * stdio children are killed there. Nothing is cached across scopes.
 *
 * Remote servers use their static headers, or a still-valid access token read
 * from the Copilot OAuth cache. The cache is never written or refreshed; a
 * server that answers 401 fails with `auth-required: <server>`.
 * Host-owned extension operations use fresh SDK sessions for HTTP/SSE,
 * preserving native authentication without changing the ordinary script path.
 */

import { defineTool, servedByCocServer, type MCPServerConfig, type Tool } from '../../agents';
import { llmToolDefinition } from '@plusplusoneplusplus/coc-native';
import { FrontMcpScope, type McpFrontChannel } from './front-mcp-scope';
import { withSdkMcpSession, isSdkToolArguments } from './sdk-mcp-client';

export const MCP_LIST_TOOLS_TOOL_NAME = 'mcp_list_tools';
export const MCP_CALL_TOOL_NAME = 'mcp_call';
export const MCP_CONNECT_TIMEOUT_MS = 15_000;

export interface McpScriptScopeOptions {
    /** The turn's resolved MCP servers (already allow-listed for its workspace). */
    servers: Record<string, MCPServerConfig> | undefined;
    /** Tools the turn leaves out, by any name of {@link mcpToolFilterNames}. */
    excludedTools?: string[];
    connectTimeoutMs?: number;
    /** Home directory holding `.copilot/mcp-oauth-config/` (tests). */
    homeDir?: string;
    /** Internal extension dispatch preserves complete result envelopes. */
    completeResults?: boolean;
    workingDirectory?: string;
    dataDir?: string;
    /** The coc-server that holds the connections (tests); by default the one this server runs behind. */
    front?: McpFrontChannel;
}

export interface McpScriptToolInfo {
    name: string;
    description?: string;
    inputSchema?: unknown;
}

/**
 * The provider-facing names an MCP tool can carry in a turn's tool filters:
 * Copilot `<server>-<tool>`, Claude `mcp__<server>__<tool>` and `<server>/<tool>`.
 */
export function mcpToolFilterNames(server: string, tool: string): string[] {
    return [`${server}-${tool}`, `mcp__${server}__${tool}`, `${server}/${tool}`];
}

/** An `isToolAllowed` filter from a turn's excluded tool names; undefined when nothing is excluded. */
export function createExcludedMcpToolFilter(
    excluded: Iterable<string> | undefined,
): ((server: string, tool: string) => boolean) | undefined {
    const names = new Set(excluded ?? []);
    if (names.size === 0) return undefined;
    return (server, tool) => !mcpToolFilterNames(server, tool).some(name => names.has(name));
}

export class McpScriptScope {
    private readonly servers: Record<string, MCPServerConfig>;
    private readonly front: FrontMcpScope;
    private readonly isToolAllowed?: (server: string, tool: string) => boolean;
    private closed = false;
    private readonly sdkRequests = new Map<AbortController, Promise<unknown>>();

    constructor(private readonly options: McpScriptScopeOptions) {
        this.servers = Object.fromEntries(
            Object.entries(options.servers ?? {}).filter(([, config]) => config.enabled !== false),
        );
        this.isToolAllowed = createExcludedMcpToolFilter(options.excludedTools);
        this.front = new FrontMcpScope({
            servers: this.servers, excludedTools: options.excludedTools, connectTimeoutMs: options.connectTimeoutMs ?? MCP_CONNECT_TIMEOUT_MS,
            homeDir: options.homeDir, completeResults: options.completeResults,
        }, options.front);
    }

    /** Server names scripts may use; read from config, nothing is started. */
    serverNames(): string[] {
        return Object.keys(this.servers);
    }

    /**
     * How `coc-server` finds the scope to answer a script itself; undefined
     * for complete results, which some servers only give this process.
     */
    get opensInCocServer(): (() => Promise<string>) | undefined {
        return this.options.completeResults ? undefined : async () => {
            if (this.closed) throw new Error('MCP scope is closed');
            return this.front.open();
        };
    }

    async listTools(server: string, signal?: AbortSignal): Promise<McpScriptToolInfo[]> {
        this.requireServer(server);
        if (this.options.completeResults && !('command' in this.servers[server])) {
            return this.sdkRequest(server, signal, async session => {
                const metadata = await session.rpc.tools.getCurrentMetadata();
                return (metadata.tools ?? []).flatMap(tool =>
                    tool.mcpServerName === server && tool.mcpToolName && this.isAllowed(server, tool.mcpToolName)
                        ? [{ name: tool.mcpToolName, description: tool.description, inputSchema: tool.input_schema }] : []);
            });
        }
        return (await this.front.listTools(server, signal)).filter(t => this.isAllowed(server, t.name));
    }

    async callTool(server: string, tool: string, args: Record<string, unknown> | undefined, signal?: AbortSignal): Promise<string> {
        this.requireServer(server);
        if (typeof tool !== 'string' || !tool) throw new Error(`unknown-tool: ${server}/${String(tool)}`);
        if (!this.isAllowed(server, tool)) throw new Error(`tool-not-allowed: ${server}/${tool}`);
        if (this.options.completeResults && !('command' in this.servers[server])) {
            return this.sdkRequest(server, signal, async session => {
                const metadata = await session.rpc.tools.getCurrentMetadata();
                const offered = metadata.tools?.find(item => item.mcpServerName === server && item.mcpToolName === tool);
                if (!offered) throw new Error(`unknown-tool: ${server}/${tool}`);
                const input = args ?? {};
                if (!isSdkToolArguments(input)) throw new Error('SDK MCP tool arguments must be JSON');
                const result = await session.rpc.tools.execute({ name: offered.name, arguments: input });
                return JSON.stringify(typeof result === 'string'
                    ? { resultType: 'success', textResultForLlm: result } : result);
            });
        }
        return this.front.callTool(server, tool, args ?? {}, signal);
    }

    /** Close every client of this scope; stdio children are killed. Idempotent. */
    async close(): Promise<void> {
        this.closed = true;
        for (const controller of this.sdkRequests.keys()) controller.abort();
        await Promise.allSettled([...this.sdkRequests.values()]);
        await this.front.close().catch(() => undefined);
    }

    private sdkRequest<T>(
        server: string, signal: AbortSignal | undefined,
        body: Parameters<typeof withSdkMcpSession<T>>[1],
    ): Promise<T> {
        const controller = new AbortController();
        const abort = () => controller.abort(signal?.reason);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        const pending = withSdkMcpSession({
            server, config: this.servers[server], signal: controller.signal,
            isToolAllowed: tool => this.isAllowed(server, tool),
            timeoutMs: this.options.connectTimeoutMs ?? MCP_CONNECT_TIMEOUT_MS,
            workingDirectory: this.options.workingDirectory,
            dataDir: this.options.dataDir,
        }, body).finally(() => {
            signal?.removeEventListener('abort', abort);
            this.sdkRequests.delete(controller);
        });
        this.sdkRequests.set(controller, pending);
        return pending;
    }

    private requireServer(server: string): void {
        if (this.closed) throw new Error('MCP scope is closed');
        if (typeof server !== 'string' || !Object.prototype.hasOwnProperty.call(this.servers, server)) {
            throw new Error(`unknown-server: ${String(server)}`);
        }
    }

    private isAllowed(server: string, tool: string): boolean {
        const allowList = this.servers[server].tools;
        if (allowList && !allowList.includes('*') && !allowList.includes(tool)) return false;
        return this.isToolAllowed?.(server, tool) ?? true;
    }
}

/** The script-facing tools of a scope. Approval and filtering wrap these at the call site. */
export function createMcpScriptTools(scope: McpScriptScope): Tool<any>[] {
    const listTools = defineTool<{ server?: string }>(MCP_LIST_TOOLS_TOOL_NAME, {
        ...llmToolDefinition(MCP_LIST_TOOLS_TOOL_NAME),
        handler: async (args, invocation) => {
            const server = args?.server as string;
            return JSON.stringify({ server, tools: await scope.listTools(server, invocation?.signal) });
        },
    });
    const call = defineTool<{ server?: string; tool?: string; args?: Record<string, unknown> }>(MCP_CALL_TOOL_NAME, {
        ...llmToolDefinition(MCP_CALL_TOOL_NAME),
        handler: async (args, invocation) =>
            scope.callTool(args?.server as string, args?.tool as string, args?.args, invocation?.signal),
    });
    const open = scope.opensInCocServer;
    if (!open) return [listTools, call];
    return [listTools, call].map(tool => servedByCocServer<any>(tool, { context: () => ({}), host: () => ({ 'mcp.scope': open }) }));
}
