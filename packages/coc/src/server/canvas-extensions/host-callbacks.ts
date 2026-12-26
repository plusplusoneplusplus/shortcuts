import type {
    CanvasExtensionCallbacks, CanvasExtensionDelivery, CanvasExtensionHostStartOptions, CanvasMcpServerList, CanvasToolMetadataResult,
} from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { OwnerScriptRunner } from '../executors/owner-script-runner';
import { runOwnerToolScript, type OwnerToolScriptOutcome } from '../canvas/owner-tool-script-service';
import { getCanvasTools, executeCanvasTool, type CanvasToolResult } from './tools';

export interface CanvasExtensionOwner {
    workspaceId: string;
    processId: string;
}

export interface CanvasExtensionCallbackDeps {
    store: Pick<ProcessStore, 'getProcess'> & Partial<Pick<ProcessStore, 'getWorkspaces' | 'onProcessOutput'>>;
    log: (message: string) => void;
    send?: (owner: CanvasExtensionOwner, extensionKey: string, prompt: string) => Promise<CanvasExtensionDelivery>;
    ephemeralQuery?: (owner: CanvasExtensionOwner, extensionKey: string, question: string) => Promise<{ answer: string }>;
    getOwnerScriptRunner?: () => OwnerScriptRunner | undefined;
    listMcpServers?: (owner: CanvasExtensionOwner) => Promise<CanvasMcpServerList>;
}

/** Fails unless the conversation may have canvases; `check` runs once it was read. */
export async function assertCanvasConversation(store: CanvasExtensionCallbackDeps['store'], owner: CanvasExtensionOwner, check: () => void): Promise<void> {
    const conversation = await store.getProcess(owner.processId, owner.workspaceId);
    const workspaces = await store.getWorkspaces?.();
    check();
    if (workspaces && !workspaces.some(workspace => workspace.id === owner.workspaceId)) throw new Error('Canvas workspace is unavailable');
    if (!conversation || conversation.archived || conversation.metadata?.workspaceId !== owner.workspaceId) {
        throw new Error('Canvas conversation is missing, archived or owned by another workspace');
    }
}

/**
 * What one start of an extension may ask of its conversation, wherever it runs. `assertActive` fails once the
 * extension has stopped, and `assertOwner` once the conversation may not have canvases any more.
 */
export function canvasExtensionCallbacks(deps: CanvasExtensionCallbackDeps, owner: CanvasExtensionOwner, extensionKey: string,
    { assertActive, assertOwner }: { assertActive: () => void; assertOwner: () => Promise<void> },
): Omit<CanvasExtensionCallbacks, 'runScript' | 'executeTool'> & Pick<CanvasExtensionHostStartOptions<CanvasToolResult, OwnerToolScriptOutcome>, 'runScript' | 'executeTool'> {
    const mcpStatuses = new Map<string, 'connected' | 'failed'>();
    let toolMetadata: CanvasToolMetadataResult | undefined;
    const assertCurrent = async () => {
        await assertOwner();
        assertActive();
    };
    const toolOptions = (signal: AbortSignal) => {
        const runner = deps.getOwnerScriptRunner?.();
        if (!runner || !deps.listMcpServers) {
            throw new Error('Canvas extension tool runtime is unavailable');
        }
        return {
            ...owner, runner, signal,
            listMcpServers: () => deps.listMcpServers!(owner),
            assertOwner: assertCurrent,
            onServerStatus: (server: string, status: 'connected' | 'failed') => {
                assertActive();
                mcpStatuses.set(server, status);
                if (status === 'failed') deps.log(`Canvas extension MCP tool discovery failed: ${server}`);
            },
        };
    };
    return {
        ...(deps.store.onProcessOutput ? { events: {
            subscribe: listener => deps.store.onProcessOutput!(owner.processId, listener),
            read: async () => {
                const process = await deps.store.getProcess(owner.processId, owner.workspaceId);
                return process && {
                    status: process.status,
                    model: typeof process.metadata?.model === 'string' ? process.metadata.model : undefined,
                    mode: typeof process.metadata?.mode === 'string' ? process.metadata.mode : undefined,
                    title: process.customTitle ?? process.title,
                    userNamed: Boolean(process.customTitle),
                    startTime: process.startTime, modifiedTime: process.endTime ?? process.startTime,
                    usage: process.cumulativeTokenUsage,
                    turns: process.conversationTurns ?? [],
                };
            },
        } } : {}),
        send: prompt => {
            assertActive();
            if (!deps.send) throw new Error('Canvas extension follow-up service is unavailable');
            return deps.send(owner, extensionKey, prompt);
        },
        runScript: async (request, tools, signal): Promise<OwnerToolScriptOutcome> => {
            assertActive();
            await assertCurrent();
            signal.throwIfAborted();
            const runner = deps.getOwnerScriptRunner?.();
            if (!runner) throw new Error('Canvas extension tool script runtime is unavailable');
            const result = await runOwnerToolScript({ ...owner, request, tools, runner, signal });
            await assertCurrent();
            return result;
        },
        listMcpServers: async () => {
            assertActive();
            await assertCurrent();
            if (!deps.listMcpServers) throw new Error('Canvas extension MCP server list is unavailable');
            const list = await deps.listMcpServers(owner);
            return { servers: list.servers.map(server => {
                const status = server.status === 'disabled' ? undefined : mcpStatuses.get(server.name);
                return status ? { ...server, status,
                    ...(status === 'failed' ? { error: 'Tool discovery failed; check MCP connection and authentication' } : {}) } : server;
            }) };
        },
        getToolMetadata: async signal => {
            assertActive();
            await assertCurrent();
            const metadata = await getCanvasTools(toolOptions(signal));
            await assertCurrent();
            signal.throwIfAborted();
            toolMetadata = metadata;
            return metadata;
        },
        executeTool: async (request, signal) => {
            assertActive();
            await assertCurrent();
            signal.throwIfAborted();
            const options = toolOptions(signal);
            toolMetadata ??= await getCanvasTools(options);
            const result = await executeCanvasTool(options, request, toolMetadata);
            await assertCurrent();
            signal.throwIfAborted();
            return result;
        },
        ephemeralQuery: question => {
            assertActive();
            if (!deps.ephemeralQuery) throw new Error('Canvas extension completion service is unavailable');
            return deps.ephemeralQuery(owner, extensionKey, question);
        },
    };
}
