/**
 * Call a tool on another CoC server's `/mcp` endpoint (Streamable HTTP,
 * stateless). Used for server-to-server thread tools; the remote is reached
 * through its tunnel's loopback forward, which its `/mcp` loopback check accepts.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const DEFAULT_TIMEOUT_MS = 30_000;

/** Call `name` with `args` and return the tool's JSON result; a tool error or transport failure throws. */
export async function callRemoteMcpTool(baseUrl: string, name: string, args: Record<string, unknown>, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<unknown> {
    const client = new Client({ name: 'coc', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL('/mcp', baseUrl));
    try {
        await client.connect(transport, { timeout: timeoutMs });
        const result = await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs });
        const content = Array.isArray(result.content) ? result.content : [];
        const text = content.map(part => (part as { type?: string; text?: string }).type === 'text' ? (part as { text: string }).text : '').join('');
        if (result.isError) throw new Error(text || `${name} failed`);
        try {
            return text ? JSON.parse(text) : undefined;
        } catch {
            throw new Error(`${name} returned a reply that is not JSON`);
        }
    } finally {
        await client.close().catch(() => undefined);
    }
}
