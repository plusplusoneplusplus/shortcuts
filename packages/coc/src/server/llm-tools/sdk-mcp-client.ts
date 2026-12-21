import { CopilotSDKService, type CopilotSessionConfig, type MCPServerConfig } from '@plusplusoneplusplus/coc-agent-sdk';
import { setTimeout as delay } from 'node:timers/promises';
import { buildTeamsMcpAuthHandler, isTeamsMcpServer } from '../messaging/teams-native-auth';

/** JSON a tool may be called with. */
export type SdkToolArguments = string | number | boolean | null | SdkToolArguments[] | { [key: string]: SdkToolArguments };

/** The Copilot CLI session RPCs an MCP operation uses (CLI `api.schema.json`). */
export interface SdkMcpSession {
    disconnect(): Promise<void>;
    rpc: {
        mcp: {
            list(): Promise<{ servers: Array<{ name: string; status: string; [key: string]: unknown }> }>;
            listTools(params: { serverName: string }): Promise<{ tools: Array<{ name: string; description?: string; [key: string]: unknown }> }>;
        };
        tools: {
            initializeAndValidate(): Promise<unknown>;
            getCurrentMetadata(): Promise<{ tools?: Array<{ name: string; description?: string; input_schema?: Record<string, unknown>; mcpServerName?: string; mcpToolName?: string }> }>;
            execute(params: { name: string; arguments?: SdkToolArguments; [key: string]: unknown }): Promise<any>;
        };
    };
}

export interface SdkMcpClient {
    createSession: (config: CopilotSessionConfig) => Promise<SdkMcpSession>;
    stop: () => Promise<unknown>;
}

export class SdkMcpConnectionError extends Error {
    constructor(readonly status: string, server: string) {
        super(`${status === 'needs-auth' ? 'auth-required' : 'connection-failed'}: ${server} (SDK MCP ${status})`);
    }
}

export function isSdkToolArguments(
    value: unknown,
): value is SdkToolArguments {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
    if (typeof value === 'number') return Number.isFinite(value);
    if (Array.isArray(value)) return value.every(isSdkToolArguments);
    return typeof value === 'object' && value !== null && Object.values(value).every(isSdkToolArguments);
}

/** One SDK-backed MCP operation, with the selected account and no inference or session reuse. */
export async function withSdkMcpSession<T>(options: {
    server: string;
    config: MCPServerConfig;
    disabledMcpServers?: string[];
    signal: AbortSignal;
    /** Omit for read-only inspection (no tool executions). */
    isToolAllowed?: (tool: string) => boolean;
    timeoutMs: number;
    workingDirectory?: string;
    dataDir?: string;
    createClient?: () => Promise<SdkMcpClient>;
}, body: (session: SdkMcpSession) => Promise<T>): Promise<T> {
    options.signal.throwIfAborted();
    if (isTeamsMcpServer(options.server, options.config) && !options.dataDir) {
        throw new Error('Managed MCP credentials are unavailable');
    }
    const createClient = options.createClient ?? (async () => {
        const service = CopilotSDKService.getInstance();
        const availability = await service.isAvailable();
        if (!availability.available) throw new Error(availability.error ?? 'MCP SDK transport is unavailable');
        return service.createClient(options.workingDirectory);
    });
    const client = await createClient();
    let session: SdkMcpSession | undefined;
    const offeredTools = new Map<string, string>();
    let stopping: Promise<unknown> | undefined;
    const stop = () => stopping ??= client.stop();
    const abort = () => { void stop().catch(() => {}); };
    options.signal.addEventListener('abort', abort, { once: true });
    try {
        options.signal.throwIfAborted();
        session = await client.createSession({
            mcpServers: { [options.server]: { ...options.config, tools: options.config.tools ?? ['*'] } },
            ...(options.disabledMcpServers ? { disabledMcpServers: options.disabledMcpServers } : {}),
            ...(options.dataDir ? {
                onMcpAuthRequest: buildTeamsMcpAuthHandler(options.dataDir, { [options.server]: options.config }, options.signal),
            } : {}),
            onPermissionRequest: request => {
                const tool = request.kind === 'mcp' && request.serverName === options.server
                    ? offeredTools.get(request.toolName) : undefined;
                return {
                    kind: tool !== undefined && options.isToolAllowed?.(tool) && !options.signal.aborted
                        ? 'approve-once' : 'reject',
                };
            },
        });
        const deadline = Date.now() + options.timeoutMs;
        while (true) {
            options.signal.throwIfAborted();
            const list = await session.rpc.mcp.list();
            const status = list.servers.find(server => server.name === options.server)?.status;
            if (status === 'connected') break;
            if (status && status !== 'pending') throw new SdkMcpConnectionError(status, options.server);
            if (Date.now() >= deadline) throw new Error(`SDK MCP initialization timed out: ${options.server}`);
            await delay(100, undefined, { signal: options.signal });
        }
        options.signal.throwIfAborted();
        if (!options.isToolAllowed) return await body(session);
        await session.rpc.tools.initializeAndValidate();
        const metadata = await session.rpc.tools.getCurrentMetadata();
        if (!metadata.tools) throw new Error(`SDK MCP tool metadata is unavailable: ${options.server}`);
        for (const tool of metadata.tools) {
            if (tool.mcpServerName === options.server && tool.mcpToolName) {
                offeredTools.set(tool.name, tool.mcpToolName);
            }
        }
        options.signal.throwIfAborted();
        return await body(session);
    } finally {
        try { if (!options.signal.aborted) await session?.disconnect(); }
        finally {
            options.signal.removeEventListener('abort', abort);
            await stop();
        }
    }
}
