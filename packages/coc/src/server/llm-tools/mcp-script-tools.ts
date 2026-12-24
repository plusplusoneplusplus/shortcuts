/**
 * MCP access for `run_tool_script`: CoC opens its own MCP client connections
 * to the servers a turn resolved and exposes them to scripts as two generic
 * tools, `mcp_list_tools` and `mcp_call`.
 *
 * One {@link McpScriptScope} owns the clients of one chat turn (or one
 * non-chat script run). Clients connect lazily on a server's first use, are
 * shared by every script in the scope, and are all closed by `close()` —
 * stdio children are killed there. Nothing is cached across scopes.
 *
 * Remote servers use their static headers, or a still-valid access token read
 * from the Copilot OAuth cache. The cache is never written or refreshed; a
 * server that answers 401 fails with `auth-required: <server>`.
 * With `COC_STORE_OWNER_MCP_CLIENT=server`, `coc-server` holds the connections
 * ({@link FrontMcpScope}), and answers the scripts it runs itself. Which servers
 * and tools a script may use is still decided here.
 * Host-owned extension operations use fresh SDK sessions for HTTP/SSE,
 * preserving native authentication without changing the ordinary script path.
 */

import { defineTool, servedByCocServer, type MCPServerConfig, type Tool } from '../../agents';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { llmToolDefinition, readMcpServerAccessToken, storeOwner } from '@plusplusoneplusplus/coc-native';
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
    /** The coc-server that holds the connections (tests); by default the one this server runs behind, if it owns them. */
    front?: McpFrontChannel;
}

export interface McpScriptToolInfo {
    name: string;
    description?: string;
    inputSchema?: unknown;
}

interface McpConnection {
    client: Client;
    tools?: McpScriptToolInfo[];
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
    private readonly connections = new Map<string, Promise<McpConnection>>();
    private readonly front?: FrontMcpScope;
    private readonly isToolAllowed?: (server: string, tool: string) => boolean;
    private closed = false;
    private readonly sdkRequests = new Map<AbortController, Promise<unknown>>();

    constructor(private readonly options: McpScriptScopeOptions) {
        this.servers = Object.fromEntries(
            Object.entries(options.servers ?? {}).filter(([, config]) => config.enabled !== false),
        );
        this.isToolAllowed = createExcludedMcpToolFilter(options.excludedTools);
        if (options.front || storeOwner('mcp_client') === 'server') {
            this.front = new FrontMcpScope({
                servers: this.servers, excludedTools: options.excludedTools, connectTimeoutMs: options.connectTimeoutMs ?? MCP_CONNECT_TIMEOUT_MS,
                homeDir: options.homeDir, completeResults: options.completeResults,
            }, options.front);
        }
    }

    /** Server names scripts may use; read from config, nothing is started. */
    serverNames(): string[] {
        return Object.keys(this.servers);
    }

    /**
     * How `coc-server` finds the scope to answer a script itself; undefined
     * when this process has to.
     */
    get opensInCocServer(): (() => Promise<string>) | undefined {
        const front = this.options.completeResults ? undefined : this.front;
        return front && (async () => {
            if (this.closed) throw new Error('MCP scope is closed');
            return front.open();
        });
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
        if (this.front) return (await this.front.listTools(server, signal)).filter(t => this.isAllowed(server, t.name));
        const connection = await this.connect(server, signal);
        return (await this.loadTools(server, connection, signal)).filter(t => this.isAllowed(server, t.name));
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
        if (this.front) return this.front.callTool(server, tool, args ?? {}, signal);
        const connection = await this.connect(server, signal);
        const tools = await this.loadTools(server, connection, signal);
        if (!tools.some(t => t.name === tool)) throw new Error(`unknown-tool: ${server}/${tool}`);
        const result = await this.request(server, () =>
            connection.client.callTool({ name: tool, arguments: args ?? {} }, undefined, { signal }));
        const text = formatCallResult(result as CallResultLike);
        if (this.options.completeResults) {
            return JSON.stringify({
                ...result,
                resultType: result.isError ? 'failure' : 'success',
                textResultForLlm: text,
                ...(result.isError ? { error: text || `${server}/${tool} failed` } : {}),
                structuredContent: result.structuredContent ?? result,
            });
        }
        if (result.isError) throw new Error(text || `${server}/${tool} failed`);
        return text;
    }

    /** Close every client of this scope; stdio children are killed. Idempotent. */
    async close(): Promise<void> {
        this.closed = true;
        for (const controller of this.sdkRequests.keys()) controller.abort();
        await Promise.allSettled([...this.sdkRequests.values()]);
        await this.front?.close().catch(() => undefined);
        const pending = [...this.connections.values()];
        this.connections.clear();
        await Promise.all(pending.map(p => p.then(c => c.client.close(), () => undefined).catch(() => undefined)));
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

    private connect(server: string, signal?: AbortSignal): Promise<McpConnection> {
        let connection = this.connections.get(server);
        if (!connection) {
            connection = this.open(server, signal);
            this.connections.set(server, connection);
            // A failed connect is not kept, so a later call can retry.
            connection.catch(() => {
                if (this.connections.get(server) === connection) this.connections.delete(server);
            });
        }
        return connection;
    }

    private async open(server: string, signal?: AbortSignal): Promise<McpConnection> {
        const client = new Client({ name: 'coc-run-tool-script', version: '1.0.0' });
        const transport = this.createTransport(server);
        // On Windows a missing command first starts cmd.exe, so this error comes
        // after the start, and connecting only says that the connection closed.
        let missing: Error | undefined;
        client.onerror = error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') missing = error; };
        try {
            await this.request(server, () => client.connect(transport, {
                signal,
                timeout: this.options.connectTimeoutMs ?? MCP_CONNECT_TIMEOUT_MS,
            }));
        } catch (err) {
            await client.close().catch(() => undefined);
            throw missing ?? err;
        }
        if (this.closed) {
            await client.close().catch(() => undefined);
            throw new Error('MCP scope is closed');
        }
        return { client };
    }

    private createTransport(server: string): Transport {
        const config = this.servers[server];
        if ('command' in config) {
            return new StdioClientTransport({
                command: config.command,
                args: config.args,
                env: { ...stringEnv(process.env), ...config.env },
                cwd: config.cwd,
                stderr: 'ignore',
            });
        }
        const headers: Record<string, string> = { ...config.headers };
        const hasAuthHeader = Object.keys(headers).some(h => h.toLowerCase() === 'authorization');
        if (!hasAuthHeader) {
            const token = readMcpServerAccessToken(config.url, this.options.homeDir);
            if (token) headers.Authorization = `Bearer ${token}`;
        }
        const url = new URL(config.url);
        return config.type === 'sse'
            ? new SSEClientTransport(url, { requestInit: { headers }, eventSourceInit: { fetch: withHeaders(headers) } })
            : new StreamableHTTPClientTransport(url, { requestInit: { headers } });
    }

    private async loadTools(server: string, connection: McpConnection, signal?: AbortSignal): Promise<McpScriptToolInfo[]> {
        if (connection.tools) return connection.tools;
        const tools: McpScriptToolInfo[] = [];
        let cursor: string | undefined;
        do {
            const page = await this.request(server, () =>
                connection.client.listTools(cursor ? { cursor } : undefined, { signal }));
            for (const t of page.tools) tools.push({ name: t.name, description: t.description, inputSchema: t.inputSchema });
            cursor = page.nextCursor;
        } while (cursor);
        connection.tools = tools;
        return tools;
    }

    /** Map transport auth failures to `auth-required: <server>`. */
    private async request<T>(server: string, fn: () => Promise<T>): Promise<T> {
        try {
            return await fn();
        } catch (err) {
            if (isUnauthorized(err)) {
                throw new Error(`auth-required: ${server} (no valid token in the Copilot MCP OAuth cache; `
                    + 'scripts cannot sign in, refresh tokens, or use provider-native Entra/Teams auth)');
            }
            throw err;
        }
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

interface CallResultLike {
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: unknown;
    toolResult?: unknown;
}

function formatCallResult(result: CallResultLike): string {
    if (result.structuredContent !== undefined) return JSON.stringify(result.structuredContent);
    if (Array.isArray(result.content)) {
        return result.content.map(part => part.type === 'text' ? part.text ?? '' : `[${part.type}]`).join('\n');
    }
    return result.toolResult === undefined ? '' : JSON.stringify(result.toolResult);
}

function isUnauthorized(err: unknown): boolean {
    if (err instanceof UnauthorizedError) return true;
    // StreamableHTTPError / SseError carry the status; SSE POSTs only say "(HTTP 401)".
    return (err as { code?: unknown } | null)?.code === 401 || /\(HTTP 401\)/.test(String((err as Error)?.message));
}

function stringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
    return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

function withHeaders(headers: Record<string, string>): typeof fetch {
    return (input, init) => fetch(input, { ...init, headers: { ...headers, ...Object.fromEntries(new Headers(init?.headers).entries()) } });
}
