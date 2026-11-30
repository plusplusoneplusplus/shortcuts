import type { OwnerScriptRunner, OwnerToolOperation } from '../executors/owner-script-runner';
import { runOwnerToolScript } from '../canvas/owner-tool-script-service';
import type { CanvasMcpServerList } from './mcp-server-list';
import type { CanvasToolMetadata, CanvasToolMetadataResult } from './tool-metadata';

export interface CanvasToolRequest {
    name: string;
    arguments: Record<string, unknown>;
}

export interface CanvasToolResult {
    resultType: 'success' | 'failure' | 'timeout' | 'rejected' | 'denied';
    textResultForLlm: string;
    error?: string;
    structuredContent?: unknown;
    [key: string]: unknown;
}

function isCanvasToolResult(value: unknown): value is CanvasToolResult {
    return value !== null && typeof value === 'object'
        && 'resultType' in value && typeof value.resultType === 'string'
        && ['success', 'failure', 'timeout', 'rejected', 'denied'].includes(value.resultType)
        && 'textResultForLlm' in value && typeof value.textResultForLlm === 'string'
        && (!('error' in value) || value.error === undefined || typeof value.error === 'string');
}

interface CanvasToolOptions {
    workspaceId: string;
    processId: string;
    runner: OwnerScriptRunner;
    signal: AbortSignal;
    listMcpServers: () => Promise<CanvasMcpServerList>;
    assertOwner: () => Promise<void>;
    onServerStatus: (server: string, status: 'connected' | 'failed') => void;
}

async function run(options: CanvasToolOptions, toolOperation: OwnerToolOperation,
    tools: string[] = [], completeMcpResults = false, timeoutMs = 30_000) {
    await options.assertOwner();
    options.signal.throwIfAborted();
    const outcome = await runOwnerToolScript({
        ...options, tools, completeMcpResults, toolOperation, request: { code: '' }, timeoutMs,
    });
    if (!outcome.ok) throw new Error(`${outcome.code}: ${outcome.error}`);
    return outcome.result;
}

/** Discover executable tools from the owner's live, policy-filtered runtime. */
export async function getCanvasTools(options: CanvasToolOptions): Promise<CanvasToolMetadataResult> {
    await options.assertOwner();
    options.signal.throwIfAborted();
    const servers = (await options.listMcpServers()).servers.filter(server => server.status !== 'disabled');
    options.signal.throwIfAborted();
    if (servers.length > 50) throw new Error('Extension tool discovery exceeds the server limit');
    const result = await run(options, { kind: 'list' });
    if (!Array.isArray(result)) throw new Error('Invalid extension tool discovery result');
    const tools: CanvasToolMetadata[] = result.map(tool => {
        if (!tool || typeof tool.name !== 'string' || typeof tool.description !== 'string'
            || !tool.inputSchema || typeof tool.inputSchema !== 'object') {
            throw new Error('Invalid extension tool metadata');
        }
        return { name: tool.name, description: tool.description, input_schema: tool.inputSchema };
    });
    const discoverServer = async (server: (typeof servers)[number]): Promise<CanvasToolMetadata[]> => {
        const outcome = await runOwnerToolScript({
            ...options, tools: [], completeMcpResults: true,
            toolOperation: { kind: 'execute', name: 'mcp_list_tools', arguments: { server: server.name } },
            request: { code: '' },
        });
        options.signal.throwIfAborted();
        await options.assertOwner();
        if (!outcome.ok) {
            if (outcome.code !== 'script-error') throw new Error(`${outcome.code}: ${outcome.error}`);
            options.onServerStatus(server.name, 'failed');
            return [];
        }
        const listed = typeof outcome.result === 'string' ? JSON.parse(outcome.result) : outcome.result;
        if (!listed || !Array.isArray(listed.tools)) throw new Error('Invalid extension server discovery result');
        const page: CanvasToolMetadata[] = [];
        for (const tool of listed.tools) {
            if (!tool || typeof tool.name !== 'string') throw new Error('Invalid extension tool metadata');
            page.push({ name: `${server.name}-${tool.name}`, description: tool.description ?? '',
                mcpServerName: server.name, mcpToolName: tool.name, input_schema: tool.inputSchema });
        }
        options.onServerStatus(server.name, 'connected');
        return page;
    };
    for (let offset = 0; offset < servers.length; offset += 4) {
        const pages = await Promise.all(servers.slice(offset, offset + 4).map(discoverServer));
        tools.push(...pages.flat());
    }
    await options.assertOwner();
    options.signal.throwIfAborted();
    if (new Set(tools.map(tool => tool.name)).size !== tools.length) {
        throw new Error('Ambiguous extension tool names');
    }
    return { tools };
}

/** A host-owned catalog resolves names; the owner runtime rechecks live server/tool access. */
export async function executeCanvasTool(
    options: CanvasToolOptions, request: CanvasToolRequest,
    metadata: CanvasToolMetadataResult,
): Promise<CanvasToolResult> {
    await options.assertOwner();
    options.signal.throwIfAborted();
    const matches = metadata.tools?.filter(tool => tool.name === request.name) ?? [];
    if (matches.length > 1) throw new Error('Ambiguous extension tool names');
    const tool = matches[0];
    if (!tool) throw new Error(`Extension tool is unavailable: ${request.name}`);
    if (tool.mcpServerName && tool.mcpToolName) {
        const servers = (await options.listMcpServers()).servers;
        if (!servers.some(server => server.name === tool.mcpServerName && server.status !== 'disabled')) {
            throw new Error(`Extension tool is unavailable: ${request.name}`);
        }
        const raw = await run(options, { kind: 'execute', name: 'mcp_call',
            arguments: { server: tool.mcpServerName, tool: tool.mcpToolName, args: request.arguments } }, [], true, 300_000);
        const result = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!isCanvasToolResult(result)) {
            throw new Error('Invalid extension tool execution result');
        }
        return result;
    }
    const result = await run(options, { kind: 'execute', ...request }, [tool.name]);
    if (isCanvasToolResult(result)) return result;
    if (result && typeof result === 'object' && 'resultType' in result) {
        throw new Error('Invalid extension tool execution result');
    }
    return { resultType: 'success', textResultForLlm: typeof result === 'string' ? result : JSON.stringify(result),
        structuredContent: result };
}
