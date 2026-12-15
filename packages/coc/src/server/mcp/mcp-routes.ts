/**
 * Local MCP endpoint: `/mcp` on the CoC server port, Streamable HTTP transport.
 *
 * Stateless: every request gets a fresh MCP server and transport, so no MCP
 * session outlives its request. The endpoint answers 404 while it is switched
 * off (checked per request, so toggling `features.mcpServer` needs no restart)
 * and 403 unless both the peer address and the `Host`/`Origin` headers are
 * loopback, which keeps LAN peers and DNS-rebinding pages out. Another CoC
 * server reaches it through a tunnel's loopback forward (`send_message`).
 */

import type * as http from 'http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isLoopbackOrigin } from '../shared/cors';
import { getServerLogger } from '../logging/server-logger';
import type { RemoteServerSource } from '../servers/workspace-directory';
import type { ServerListRow } from '../servers/server-list';
import { createChatToolsClient, createChatToolsServer, type ChatToolsClient, type ChatToolsOptions, type ChatToolsRemote } from './chat-tools';

export const MCP_PATH = '/mcp';

export interface McpRouteOptions {
    /** Whether the endpoint is on right now. */
    isEnabled: () => boolean;
    /** Client the tools use to reach this server's RPCs. */
    getClient: () => ChatToolsClient;
    /** Registered remote CoC servers whose workspaces the tools also expose. */
    getRemotes?: () => ChatToolsRemote[];
    /** This machine and the registered remotes with sandbox capacity (`list_remote_servers`). */
    listServers?: () => Promise<ServerListRow[]>;
    /** Run an action on this machine's link to a remote (`update_remote_server`). */
    updateServer?: ChatToolsOptions['updateServer'];
    /** List, close or delete sandboxes here or on a remote (`manage_sandbox`). */
    manageSandbox?: ChatToolsOptions['manageSandbox'];
    /** Start a sandbox thread on this server (`send_message` for other CoC servers). */
    startSandboxThread?: ChatToolsOptions['startSandboxThread'];
    /** Start a sandbox thread for one of this server's projects (`send_message` with `project`). */
    startProjectThread?: ChatToolsOptions['startProjectThread'];
}

/**
 * Build the `/mcp` request interceptor. It sits in front of the main router
 * (which only dispatches `/api/*` routes) and returns true when it took the
 * request.
 */
export function createMcpRequestHandler(options: McpRouteOptions): (req: http.IncomingMessage, res: http.ServerResponse) => boolean {
    return (req, res) => {
        const pathname = (req.url ?? '/').split('?', 1)[0];
        if (pathname !== MCP_PATH) {return false;}
        void handleMcpRequest(req, res, options);
        return true;
    };
}

/**
 * Map registered remote servers to chat-tool remotes, each with a client
 * aimed at its current effective URL (cached per URL). Listing never connects
 * an idle tunnel; such a server has no client and reports offline.
 */
export function createRemoteChatToolsSource(source: RemoteServerSource): () => ChatToolsRemote[] {
    const clients = new Map<string, ChatToolsClient>();
    return () => {
        const servers = source.list();
        const live = new Set(servers.map(server => server.effectiveUrl).filter((url): url is string => !!url));
        for (const url of clients.keys()) {
            if (!live.has(url)) {clients.delete(url);}
        }
        return servers.map(server => {
            const baseUrl = server.effectiveUrl;
            let client: ChatToolsClient | undefined;
            if (baseUrl) {
                client = clients.get(baseUrl) ?? createChatToolsClient(baseUrl);
                clients.set(baseUrl, client);
            }
            return { id: server.id, name: server.label || server.id, client };
        });
    };
}

/** A chat tools client aimed at this server's own loopback base URL. */
export function createLoopbackChatToolsClient(getBaseUrl: () => string): () => ChatToolsClient {
    let client: ChatToolsClient | undefined;
    let clientBaseUrl: string | undefined;
    return () => {
        const baseUrl = getBaseUrl();
        if (!client || clientBaseUrl !== baseUrl) {
            client = createChatToolsClient(baseUrl);
            clientBaseUrl = baseUrl;
        }
        return client;
    };
}

async function handleMcpRequest(req: http.IncomingMessage, res: http.ServerResponse, options: McpRouteOptions): Promise<void> {
    if (!options.isEnabled()) {
        sendJsonRpcError(res, 404, 'The CoC MCP server is turned off. Enable it in CoC (features.mcpServer) or start with `coc serve --mcp`.');
        return;
    }
    if (!isLoopbackRequest(req)) {
        sendJsonRpcError(res, 403, 'The CoC MCP server accepts loopback clients only.');
        return;
    }
    if (req.method !== 'POST') {
        // Stateless mode has no standalone SSE stream or session to delete.
        res.setHeader('Allow', 'POST');
        sendJsonRpcError(res, 405, 'Method not allowed.');
        return;
    }

    const server = createChatToolsServer(options.getClient(), { getRemotes: options.getRemotes, listServers: options.listServers, updateServer: options.updateServer, manageSandbox: options.manageSandbox, startSandboxThread: options.startSandboxThread, startProjectThread: options.startProjectThread });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
        void transport.close();
        void server.close();
    });
    try {
        await server.connect(transport);
        await transport.handleRequest(req, res);
    } catch (err) {
        getServerLogger().error({ err }, '[mcp] request failed');
        if (!res.headersSent) {sendJsonRpcError(res, 500, 'Internal server error.');}
    }
}

/** True when the peer, the `Host` header and any `Origin` header are all loopback. */
export function isLoopbackRequest(req: http.IncomingMessage): boolean {
    if (!isLoopbackAddress(req.socket.remoteAddress)) {return false;}
    const host = req.headers.host;
    if (!host || !isLoopbackOrigin(`http://${host}`)) {return false;}
    const origin = req.headers.origin;
    return origin === undefined || isLoopbackOrigin(origin);
}

function isLoopbackAddress(address: string | undefined): boolean {
    if (!address) {return false;}
    const plain = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
    return plain === '::1' || plain.startsWith('127.');
}

function sendJsonRpcError(res: http.ServerResponse, status: number, message: string): void {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
}
