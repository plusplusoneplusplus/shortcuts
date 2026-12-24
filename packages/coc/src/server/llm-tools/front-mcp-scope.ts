/**
 * A script scope's MCP connections held by `coc-server`
 * (`COC_STORE_OWNER_MCP_CLIENT=server`, `rust/server/src/mcp_client.rs` in
 * coc-native). The scope is opened with the first request and lives as long as
 * its `open` stream; ending a request's stream cancels the request.
 */
import { randomUUID } from 'crypto';
import { getMcpOauthCacheDir, internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';
import type { MCPServerConfig } from '../../agents';
import type { McpScriptToolInfo } from './mcp-script-tools';

export type McpFrontChannel = Pick<InternalChannelClient, 'stream'>;

export interface FrontMcpScopeOptions {
    servers: Record<string, MCPServerConfig>;
    connectTimeoutMs: number;
    excludedTools?: string[];
    homeDir?: string;
    completeResults?: boolean;
}

function wireServer(name: string, config: MCPServerConfig): object {
    const { tools } = config;
    return 'command' in config
        ? { name, tools, type: 'stdio', command: config.command, args: config.args, env: config.env, cwd: config.cwd }
        : { name, tools, type: config.type === 'sse' ? 'sse' : 'http', url: config.url, headers: config.headers };
}

export class FrontMcpScope {
    private readonly scope = randomUUID();
    private readonly closing = new AbortController();
    private opened?: Promise<string>;

    constructor(private readonly options: FrontMcpScopeOptions, private readonly channel: McpFrontChannel = internalChannel()) {}

    async listTools(server: string, signal?: AbortSignal): Promise<McpScriptToolInfo[]> {
        return JSON.parse(await this.request('list', { server }, signal)) as McpScriptToolInfo[];
    }

    callTool(server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
        return this.request('call', { server, tool, args: JSON.stringify(args) }, signal);
    }

    /** Resolves once the scope's servers have ended. */
    async close(): Promise<void> {
        if (!this.opened) {return;}
        try {
            await this.opened;
            await this.answer('close', {});
        } finally {
            this.closing.abort();
        }
    }

    /** Opens the scope once; answers its name there. */
    open(): Promise<string> {
        return this.opened ??= new Promise((resolve, reject) => {
            const { servers, excludedTools, connectTimeoutMs, homeDir, completeResults } = this.options;
            this.channel.stream('mcp_client', 'open', {
                scope: this.scope,
                servers: Object.entries(servers).map(([name, config]) => wireServer(name, config)),
                excluded: excludedTools ?? [],
                connectTimeoutMs,
                tokenCache: getMcpOauthCacheDir(homeDir),
                completeResults: completeResults === true,
            }, () => resolve(this.scope), this.closing.signal).then(() => reject(new Error('MCP scope is closed')), reject);
        });
    }

    private async request(op: 'list' | 'call', body: object, signal?: AbortSignal): Promise<string> {
        await this.open();
        try {
            return await this.answer(op, body, signal);
        } catch (error) {
            // What the MCP SDK's client reports for a cancelled request.
            if (signal?.aborted) {throw new Error(`MCP error -32001: ${String(signal.reason)}`);}
            throw error;
        }
    }

    private async answer(op: string, body: object, signal?: AbortSignal): Promise<string> {
        let answer: { text?: string; error?: string } | undefined;
        await this.channel.stream('mcp_client', op, { scope: this.scope, ...body },
            line => { answer = line as typeof answer; }, signal);
        if (answer?.text === undefined) {throw new Error(answer?.error ?? 'MCP scope is closed');}
        return answer.text;
    }
}
