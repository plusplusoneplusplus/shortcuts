/**
 * Covers exposing CoC LLM tools to Copilot through the coc_llm_tools MCP bridge:
 * - the session gets a local MCP server entry instead of native `tools`
 * - built-ins a CoC tool overrides are excluded; caller-excluded CoC tools are not served;
 *   caller MCP servers and exclusions are kept
 * - bridged CoC tool permission requests are approved without the caller's handler
 * - tool events and the answer fallback see bare CoC tool names
 * - the bridge registration is torn down after the turn, also on failure
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CopilotClient } from '@github/copilot-sdk';
import { RequestRunner } from '../../src/request-runner';
import { SessionManager } from '../../src/session-manager';
import { StreamingSession, type ISessionEvent, type IStreamableSession } from '../../src/streaming-session';
import { cocToolBridgeServer } from '../../src/llm-tools/bridge-server';
import { COC_LLM_TOOLS_ENDPOINT_ENV, COC_LLM_TOOLS_TOKEN_ENV } from '../../src/llm-tools/mcp-config';
import { COPILOT_COC_TOOLS_TIMEOUT_MS, registerCopilotCocTools, isCocToolPermissionRequest } from '../../src/copilot-coc-tools';
import { createMockSession } from '../helpers/mock-sdk';
import type { PermissionRequest, Tool, ToolEvent } from '../../src/types';

function tool(name: string, extra: Partial<Tool<any>> = {}): Tool<any> {
    return { name, description: `desc ${name}`, parameters: { type: 'object', properties: {} }, handler: vi.fn(async () => `ran ${name}`), ...extra };
}

function makeRunner(client: object) {
    return new RequestRunner(async () => ({ available: true }), async () => client as unknown as CopilotClient, new SessionManager());
}

function makeClient(session = createMockSession()) {
    return { createSession: vi.fn().mockResolvedValue(session), resumeSession: vi.fn().mockResolvedValue(session), stop: vi.fn() };
}

afterEach(() => { expect(cocToolBridgeServer.activeCount).toBe(0); });

describe('registerCopilotCocTools', () => {
    it('serves the turn tools from a local MCP server with a blocking-safe timeout', async () => {
        const reg = (await registerCopilotCocTools([tool('ask_user', { overridesBuiltInTool: true }), tool('pad_read')], { sessionId: 'sess-1' }))!;
        try {
            const server = reg.mcpServers.coc_llm_tools as Record<string, any>;
            expect(server).toMatchObject({ type: 'local', tools: ['*'], timeout: COPILOT_COC_TOOLS_TIMEOUT_MS });
            expect(COPILOT_COC_TOOLS_TIMEOUT_MS).toBeLessThanOrEqual(2 ** 31 - 1);
            expect(server.args).toHaveLength(1);
            expect(reg.excludedTools).toEqual(['builtin:ask_user']);

            const endpoint = server.env[COC_LLM_TOOLS_ENDPOINT_ENV];
            const res = await fetch(`${endpoint}/list`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', authorization: `Bearer ${server.env[COC_LLM_TOOLS_TOKEN_ENV]}` },
                body: '{}',
            });
            const body = await res.json() as { tools: Array<{ name: string }> };
            expect(body.tools.map(t => t.name)).toEqual(['ask_user', 'pad_read']);
        } finally {
            reg.cleanup();
        }
    });
});

describe('registerCopilotCocTools exclusions', () => {
    it('leaves out CoC tools the caller excluded by bare name', async () => {
        const reg = (await registerCopilotCocTools([tool('pad_read'), tool('create_pull_request')], { excludedTools: ['create_pull_request', 'bash'] }))!;
        try {
            const env = (reg.mcpServers.coc_llm_tools as Record<string, any>).env;
            const res = await fetch(`${env[COC_LLM_TOOLS_ENDPOINT_ENV]}/list`, {
                method: 'POST', headers: { authorization: `Bearer ${env[COC_LLM_TOOLS_TOKEN_ENV]}` }, body: '{}',
            });
            expect(((await res.json()) as { tools: Array<{ name: string }> }).tools.map(t => t.name)).toEqual(['pad_read']);
        } finally {
            reg.cleanup();
        }
    });

    it('registers nothing when every tool is excluded', async () => {
        expect(await registerCopilotCocTools([tool('cron')], { excludedTools: ['cron'] })).toBeUndefined();
    });
});

describe('isCocToolPermissionRequest', () => {
    it.each([
        [{ kind: 'mcp', serverName: 'coc_llm_tools', toolName: 'pad_write' }, true],
        [{ kind: 'mcp', serverName: 'github', toolName: 'search' }, false],
        [{ kind: 'custom-tool', toolName: 'pad_write' }, false],
        [{ kind: 'shell', fullCommandText: 'ls' }, false],
    ])('%o -> %s', (request, expected) => {
        expect(isCocToolPermissionRequest(request as unknown as PermissionRequest)).toBe(expected);
    });
});

describe('RequestRunner with CoC tools', () => {
    it('merges the CoC server with caller MCP servers and exclusions, without native tools', async () => {
        const client = makeClient();
        const result = await makeRunner(client).send({
            prompt: 'p', loadDefaultMcpConfig: false,
            tools: [tool('ask_user', { overridesBuiltInTool: true })],
            mcpServers: { github: { type: 'http', url: 'https://example.test/mcp', tools: ['*'] } },
            excludedTools: ['web_fetch'],
        });
        expect(result.success).toBe(true);
        const config = client.createSession.mock.calls[0][0];
        expect(config).not.toHaveProperty('tools');
        expect(Object.keys(config.mcpServers).sort()).toEqual(['coc_llm_tools', 'github']);
        expect(config.excludedTools).toEqual(['web_fetch', 'builtin:ask_user']);
    });

    it.each([
        { tools: [] },
        { tools: [tool('cron')], excludedTools: ['cron'] },
    ])('adds no CoC server when no tool is left to serve (%o)', async options => {
        const client = makeClient();
        await makeRunner(client).send({ prompt: 'p', loadDefaultMcpConfig: false, ...options });
        expect(client.createSession.mock.calls[0][0]).not.toHaveProperty('mcpServers');
    });

    it('approves bridged CoC tools without asking the handler, which still decides other requests', async () => {
        const client = makeClient();
        const onPermissionRequest = vi.fn(() => ({ kind: 'reject' as const }));
        await makeRunner(client).send({ prompt: 'p', loadDefaultMcpConfig: false, tools: [tool('pad_write')], onPermissionRequest });
        const handler = client.createSession.mock.calls[0][0].onPermissionRequest;
        expect(handler({ kind: 'mcp', serverName: 'coc_llm_tools', toolName: 'pad_write', readOnly: false }, { sessionId: 's' })).toEqual({ kind: 'approve-once' });
        expect(onPermissionRequest).not.toHaveBeenCalled();
        expect(handler({ kind: 'mcp', serverName: 'github', toolName: 'search', readOnly: true }, { sessionId: 's' })).toEqual({ kind: 'reject' });
        expect(onPermissionRequest).toHaveBeenCalledOnce();
    });

    it('unregisters the bridge when the session cannot be created', async () => {
        const client = { createSession: vi.fn().mockRejectedValue(new Error('boom')), resumeSession: vi.fn(), stop: vi.fn() };
        const result = await makeRunner(client).send({ prompt: 'p', loadDefaultMcpConfig: false, tools: [tool('pad_read')] });
        expect(result.success).toBe(false);
    });
});

describe('StreamingSession with bridged CoC tools', () => {
    function mockSession() {
        let handler: ((event: ISessionEvent) => void) | undefined;
        const session: IStreamableSession = {
            sessionId: 's',
            on: vi.fn((h: (event: ISessionEvent) => void) => { handler = h; return () => { handler = undefined; }; }),
            send: vi.fn(() => Promise.resolve()),
            disconnect: vi.fn(() => Promise.resolve()),
        };
        return { session, emit: (event: ISessionEvent) => handler?.(event) };
    }

    it('reports CoC tools by bare name and leaves other MCP tools alone', async () => {
        const { session, emit } = mockSession();
        const events: ToolEvent[] = [];
        const intercepted = vi.fn();
        const promise = new StreamingSession().run(session, {
            prompt: 'p', timeoutMs: 5000, onToolEvent: e => events.push(e), toolResultInterceptors: { ask_user: intercepted },
        });
        emit({ type: 'tool.execution_start', data: { toolCallId: 'a', toolName: 'coc_llm_tools-ask_user', mcpServerName: 'coc_llm_tools', mcpToolName: 'ask_user' } });
        emit({ type: 'tool.execution_complete', data: { toolCallId: 'a', success: true, result: { content: 'answered' } } });
        emit({ type: 'tool.execution_start', data: { toolCallId: 'b', toolName: 'github-search', mcpServerName: 'github', mcpToolName: 'search' } });
        emit({ type: 'session.idle' });
        await promise;
        expect(events.filter(e => e.type === 'tool-start').map(e => e.toolName)).toEqual(['ask_user', 'github-search']);
        expect(intercepted).toHaveBeenCalledWith({}, 'answered', 'a');
    });

    it('recovers a thinking-only answer before a bridged suggest_follow_ups call', async () => {
        const { session, emit } = mockSession();
        const promise = new StreamingSession().run(session, { prompt: 'p', timeoutMs: 5000 });
        emit({ type: 'assistant.message', data: {
            content: '', reasoningText: 'The answer.',
            toolRequests: [{ toolCallId: 'f', name: 'coc_llm_tools-suggest_follow_ups', mcpServerName: 'coc_llm_tools', mcpToolName: 'suggest_follow_ups' }],
        } });
        emit({ type: 'session.idle' });
        expect((await promise).response).toBe('The answer.');
    });
});
