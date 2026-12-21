import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexSDKService } from '../../../src/agents/codex-sdk-service';
import { cocToolBridgeServer } from '../../../src/agents/llm-tools/bridge-server';
import {
    COC_LLM_TOOLS_MCP_SERVER_NAME,
} from '../../../src/agents/llm-tools/mcp-config';
import type { Tool } from '../../../src/agents/types';

function makeThread(threadId = 'thread-1', itemEvents: Array<{ type: 'item.started' | 'item.completed'; item: Record<string, unknown> }> = []) {
    return {
        id: threadId,
        runStreamed: vi.fn(async () => ({
            events: (async function* () {
                yield { type: 'thread.started' as const, thread_id: threadId };
                for (const event of itemEvents) {
                    yield event;
                }
                yield { type: 'item.completed' as const, item: { id: 'i1', type: 'agent_message', text: 'ok' } };
            })(),
        })),
    };
}

/** A turn-client factory mock (stands in for the app-server client) that records its thread config. */
function makeCodexCtor() {
    const instances: Array<{ options: unknown; client: { startThread: ReturnType<typeof vi.fn>; resumeThread: ReturnType<typeof vi.fn>; setThreadConfig: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> } }> = [];
    const ctor = vi.fn(function (this: unknown, options?: unknown) {
        const client = {
            startThread: vi.fn(() => makeThread()),
            resumeThread: vi.fn(() => makeThread()),
            setThreadConfig: vi.fn(),
            close: vi.fn(),
        };
        instances.push({ options, client });
        return client;
    }) as unknown as new (options?: unknown) => unknown;
    return { ctor, instances };
}

function tool(name: string): Tool<any> {
    return {
        name,
        description: `desc ${name}`,
        parameters: { type: 'object', properties: {} },
        handler: vi.fn(async () => 'ok'),
    } as Tool<any>;
}

describe('CodexSDKService MCP tool wiring', () => {
    let svc: CodexSDKService | undefined;

    afterEach(() => {
        svc?.dispose();
        svc = undefined;
        cocToolBridgeServer.closeAll();
    });

    it('preserves mixed MCP screenshot images in events and persisted calls', async () => {
        svc = new CodexSDKService();
        const content = [{ type: 'text', text: 'ok' }, { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/jpeg' }];
        const item = { id: 'shot', type: 'mcp_tool_call', server: COC_LLM_TOOLS_MCP_SERVER_NAME,
            tool: 'browser', arguments: { action: 'screenshot' }, result: { content } };
        (svc as unknown as { sdk: unknown }).sdk = {
            startThread: vi.fn(() => makeThread('thread-shot', [
                { type: 'item.started', item }, { type: 'item.completed', item },
            ])), resumeThread: vi.fn(),
        };
        (svc as unknown as { availabilityCache: unknown }).availabilityCache = { available: true };
        const onToolEvent = vi.fn();
        const result = await svc.sendMessage({ prompt: 'screenshot', onToolEvent });
        expect(JSON.parse(result.toolCalls![0].result!)).toEqual({ content });
        expect(onToolEvent.mock.calls.find(([event]) => event.type === 'tool-complete')?.[0].result).toBe(result.toolCalls![0].result);
    });

    it('builds a per-request app-server client with generated mcp_servers thread config when tools are present', async () => {
        svc = new CodexSDKService();
        const { ctor, instances } = makeCodexCtor();
        // Default (no-MCP) client used when no tools.
        const defaultClient = { startThread: vi.fn(() => makeThread()), resumeThread: vi.fn() };
        (svc as unknown as { sdk: unknown }).sdk = defaultClient;
        (svc as unknown as { codexCtor: unknown }).codexCtor = ctor;
        (svc as unknown as { appServerClientFactory: unknown }).appServerClientFactory = (options: unknown) => new (ctor as new (o?: unknown) => unknown)(options);
        (svc as unknown as { availabilityCache: unknown }).availabilityCache = { available: true };

        const result = await svc.sendMessage({ prompt: 'hi', tools: [tool('ask_user'), tool('create_update_work_item')] });
        expect(result.success).toBe(true);

        // A fresh client was constructed for this request (not the default one).
        expect(ctor).toHaveBeenCalledTimes(1);
        expect(instances).toHaveLength(1);
        const built = instances[0].client.setThreadConfig.mock.calls[0][0] as { mcp_servers?: Record<string, any> };
        const servers = built.mcp_servers;
        expect(servers).toBeDefined();
        const entry = servers![COC_LLM_TOOLS_MCP_SERVER_NAME];
        expect(entry).toBeDefined();
        expect(entry.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
        expect(entry.http_headers.Authorization).toMatch(/^Bearer .+/);
        expect(entry).not.toHaveProperty('command');
        expect(entry.enabled_tools).toEqual(['ask_user', 'create_update_work_item']);
        // Blocking tools (e.g. ask_user) must not be aborted by Codex's default MCP
        // tool timeout: the server entry pins an effectively-unbounded tool_timeout_sec.
        expect(entry.tool_timeout_sec).toBe(31_536_000);

        // The per-request client (not the default) ran the thread, and is closed after it.
        expect(instances[0].client.startThread).toHaveBeenCalledTimes(1);
        expect(instances[0].client.close).toHaveBeenCalledTimes(1);
        expect(defaultClient.startThread).not.toHaveBeenCalled();
    });

    it('launches a fresh Codex client with the chat environment variables, with or without tools', async () => {
        svc = new CodexSDKService();
        const { ctor, instances } = makeCodexCtor();
        const defaultClient = { startThread: vi.fn(() => makeThread()), resumeThread: vi.fn() };
        (svc as unknown as { sdk: unknown }).sdk = defaultClient;
        (svc as unknown as { codexCtor: unknown }).codexCtor = ctor;
        (svc as unknown as { appServerClientFactory: unknown }).appServerClientFactory = (options: unknown) => new (ctor as new (o?: unknown) => unknown)(options);
        (svc as unknown as { availabilityCache: unknown }).availabilityCache = { available: true };

        await svc.sendMessage({ prompt: 'hi', environmentVariables: { COC_TEST_STAGE: 'ci' } });
        await svc.sendMessage({ prompt: 'hi', tools: [tool('ask_user')], environmentVariables: { COC_TEST_STAGE: 'ci' } });
        await svc.sendMessage({ prompt: 'hi' });

        expect(instances).toHaveLength(2);
        for (const instance of instances) {
            const env = (instance.options as { env?: Record<string, string> }).env;
            expect(env).toEqual(expect.objectContaining({ COC_TEST_STAGE: 'ci' }));
            expect(env!.PATH).toBe(process.env.PATH);
        }
        // Each env client is short-lived and closed after its turn.
        for (const instance of instances) {
            expect((instance.options as { idleClose?: boolean }).idleClose).toBe(true);
            expect(instance.client.close).toHaveBeenCalled();
        }
        expect(instances[1].client.setThreadConfig).toHaveBeenCalledWith(expect.objectContaining({
            mcp_servers: expect.objectContaining({ [COC_LLM_TOOLS_MCP_SERVER_NAME]: expect.anything() }),
        }));
        expect(defaultClient.startThread).toHaveBeenCalledTimes(1);
    });

    it('applies codexThreadConfig to the turn thread, never to the shared client', async () => {
        svc = new CodexSDKService();
        const { ctor, instances } = makeCodexCtor();
        const defaultClient = { startThread: vi.fn(() => makeThread()), resumeThread: vi.fn(), setThreadConfig: vi.fn() };
        (svc as unknown as { sdk: unknown }).sdk = defaultClient;
        (svc as unknown as { codexCtor: unknown }).codexCtor = ctor;
        (svc as unknown as { appServerClientFactory: unknown }).appServerClientFactory = (options: unknown) => new (ctor as new (o?: unknown) => unknown)(options);
        (svc as unknown as { availabilityCache: unknown }).availabilityCache = { available: true };
        const codexThreadConfig = { features: { async_compaction: true }, model_auto_compact_token_limit: 600 };

        await svc.sendMessage({ prompt: 'hi', codexThreadConfig });
        await svc.sendMessage({ prompt: 'hi', tools: [tool('ask_user')], codexThreadConfig });

        // No tools: a fresh client takes the config; the shared client is untouched.
        expect(defaultClient.startThread).not.toHaveBeenCalled();
        expect(defaultClient.setThreadConfig).not.toHaveBeenCalled();
        expect(instances).toHaveLength(2);
        expect(instances[0].client.setThreadConfig).toHaveBeenCalledWith(codexThreadConfig);
        expect(instances[0].client.close).toHaveBeenCalled();
        // Tools: the config rides beside CoC's mcp_servers.
        expect(instances[1].client.setThreadConfig).toHaveBeenCalledWith(expect.objectContaining({
            ...codexThreadConfig,
            mcp_servers: expect.objectContaining({ [COC_LLM_TOOLS_MCP_SERVER_NAME]: expect.anything() }),
        }));
    });

    it('deduplicates the Codex MCP enabled_tools allow-list', async () => {
        svc = new CodexSDKService();
        const { ctor, instances } = makeCodexCtor();
        (svc as unknown as { sdk: unknown }).sdk = { startThread: vi.fn(() => makeThread()), resumeThread: vi.fn() };
        (svc as unknown as { codexCtor: unknown }).codexCtor = ctor;
        (svc as unknown as { appServerClientFactory: unknown }).appServerClientFactory = (options: unknown) => new (ctor as new (o?: unknown) => unknown)(options);
        (svc as unknown as { availabilityCache: unknown }).availabilityCache = { available: true };

        await svc.sendMessage({ prompt: 'hi', tools: [tool('ask_user'), tool('ask_user'), tool('search_conversations')] });

        const built = instances[0].client.setThreadConfig.mock.calls[0][0] as { mcp_servers?: Record<string, any> };
        const entry = built.mcp_servers?.[COC_LLM_TOOLS_MCP_SERVER_NAME];
        expect(entry.enabled_tools).toEqual(['ask_user', 'search_conversations']);
    });

    it('tears down the bridge registration after the turn completes', async () => {
        svc = new CodexSDKService();
        const { ctor } = makeCodexCtor();
        (svc as unknown as { sdk: unknown }).sdk = { startThread: vi.fn(() => makeThread()), resumeThread: vi.fn() };
        (svc as unknown as { codexCtor: unknown }).codexCtor = ctor;
        (svc as unknown as { appServerClientFactory: unknown }).appServerClientFactory = (options: unknown) => new (ctor as new (o?: unknown) => unknown)(options);
        (svc as unknown as { availabilityCache: unknown }).availabilityCache = { available: true };

        expect(cocToolBridgeServer.activeCount).toBe(0);
        await svc.sendMessage({ prompt: 'hi', tools: [tool('ask_user')] });
        // Registration is disposed in finally → server torn down.
        expect(cocToolBridgeServer.activeCount).toBe(0);
        expect(cocToolBridgeServer.endpoint).toBeNull();
    });

    it('reuses the shared client and skips MCP wiring when no tools are passed', async () => {
        svc = new CodexSDKService();
        const { ctor } = makeCodexCtor();
        const defaultClient = { startThread: vi.fn(() => makeThread()), resumeThread: vi.fn() };
        (svc as unknown as { sdk: unknown }).sdk = defaultClient;
        (svc as unknown as { codexCtor: unknown }).codexCtor = ctor;
        (svc as unknown as { appServerClientFactory: unknown }).appServerClientFactory = (options: unknown) => new (ctor as new (o?: unknown) => unknown)(options);
        (svc as unknown as { availabilityCache: unknown }).availabilityCache = { available: true };

        await svc.sendMessage({ prompt: 'hi' });
        expect(ctor).not.toHaveBeenCalled();
        expect(defaultClient.startThread).toHaveBeenCalledTimes(1);
        expect(cocToolBridgeServer.activeCount).toBe(0);
    });

    it('stores first-party CoC MCP tool arguments directly on captured tool calls', async () => {
        svc = new CodexSDKService();
        const questionArgs = {
            questions: [
                {
                    question: 'Which provider should handle this?',
                    type: 'select',
                    options: [{ value: 'auto', label: 'Auto' }],
                },
            ],
        };
        const toolItem = {
            id: 'ask-1',
            type: 'mcp_tool_call',
            server: COC_LLM_TOOLS_MCP_SERVER_NAME,
            tool: 'ask_user',
            arguments: questionArgs,
            result: { content: [{ type: 'text', text: JSON.stringify([{ questionId: 'q1', answer: 'auto', skipped: false }]) }] },
        };
        const defaultClient = {
            startThread: vi.fn(() => makeThread('thread-ask', [
                { type: 'item.started', item: toolItem },
                { type: 'item.completed', item: toolItem },
            ])),
            resumeThread: vi.fn(),
        };
        (svc as unknown as { sdk: unknown }).sdk = defaultClient;
        (svc as unknown as { availabilityCache: unknown }).availabilityCache = { available: true };

        const result = await svc.sendMessage({ prompt: 'hi' });

        expect(result.success).toBe(true);
        expect(result.toolCalls).toHaveLength(1);
        expect(result.toolCalls?.[0]).toMatchObject({
            id: 'ask-1',
            name: 'ask_user',
            status: 'completed',
            args: questionArgs,
        });
        expect(result.toolCalls?.[0].args).not.toHaveProperty('arguments');
        expect(result.toolCalls?.[0].args).not.toHaveProperty('server');
    });

    it('keeps external MCP tool arguments nested with server metadata', async () => {
        svc = new CodexSDKService();
        const toolArguments = { query: 'open issues' };
        const toolItem = {
            id: 'external-1',
            type: 'mcp_tool_call',
            server: 'external_search',
            tool: 'search',
            arguments: toolArguments,
            result: { content: [{ type: 'text', text: 'done' }] },
        };
        const defaultClient = {
            startThread: vi.fn(() => makeThread('thread-external', [
                { type: 'item.started', item: toolItem },
                { type: 'item.completed', item: toolItem },
            ])),
            resumeThread: vi.fn(),
        };
        (svc as unknown as { sdk: unknown }).sdk = defaultClient;
        (svc as unknown as { availabilityCache: unknown }).availabilityCache = { available: true };

        const result = await svc.sendMessage({ prompt: 'hi' });

        expect(result.success).toBe(true);
        expect(result.toolCalls?.[0]).toMatchObject({
            id: 'external-1',
            name: 'search',
            status: 'completed',
            args: {
                server: 'external_search',
                arguments: toolArguments,
            },
        });
    });
});
