/**
 * AcpSDKService against a real child process: coc-native's rust/core/tests/fixtures/acp_turn/mock-agent.mjs,
 * a scripted ACP v1 agent speaking newline-delimited JSON-RPC on stdio.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AcpSDKService, type AcpAgentSpec } from '../../../src/agents/acp/acp-sdk-service';
import { RewindUnsupportedError, CompactUnsupportedError } from '../../../src/agents/sdk-service-interface';
import { approveAllPermissions } from '../../../src/agents/types';
import type { ToolEvent } from '../../../src/agents/types';

const MOCK_AGENT = path.join(__dirname, '..', '..', '..', '..', 'coc-native', 'rust', 'core', 'tests', 'fixtures', 'acp_turn', 'mock-agent.mjs');

function makeService(overrides: Partial<AcpAgentSpec> = {}): AcpSDKService {
    return new AcpSDKService({
        provider: 'mock-acp',
        displayName: 'Mock ACP',
        command: process.execPath,
        args: launch => [MOCK_AGENT, ...(launch.model ? ['--model', launch.model] : []), ...(launch.reasoningEffort ? ['--effort', launch.reasoningEffort] : [])],
        ...overrides,
    }, { usagePollIntervalMs: 20 });
}

let services: AcpSDKService[] = [];
function service(overrides?: Partial<AcpAgentSpec>): AcpSDKService {
    const svc = makeService(overrides);
    services.push(svc);
    return svc;
}

afterEach(async () => {
    for (const svc of services) {await svc.cleanup();}
    services = [];
});

describe('AcpSDKService availability', () => {
    it('is available when the agent completes the ACP handshake', async () => {
        await expect(service().isAvailable()).resolves.toEqual({ available: true });
    });

    it('reports a missing command with the install hint', async () => {
        const result = await service({ command: path.join(os.tmpdir(), 'no-such-acp-agent'), args: [], installHint: 'Install it with: pip install x' }).isAvailable();
        expect(result.available).toBe(false);
        expect(result.error).toContain('Mock ACP is not available');
        expect(result.error).toContain('pip install x');
    });

    it('rejects an agent speaking another protocol version', async () => {
        const result = await service({ env: { MOCK_ACP_PROTOCOL: '2' } }).isAvailable();
        expect(result.available).toBe(false);
        expect(result.error).toContain('unsupported ACP protocol version 2');
    });

    it('lists models from the spec, or none by default', async () => {
        await expect(service().listModels()).resolves.toEqual([]);
        const models = [{ id: 'm1', name: 'Model 1' }];
        await expect(service({ listModels: async () => models }).listModels()).resolves.toEqual(models);
    });
});

describe('AcpSDKService.sendMessage', () => {
    it('streams the reply, reports the session and ends the stream', async () => {
        const chunks: string[] = [];
        const created: string[] = [];
        const result = await service().sendMessage({
            prompt: 'hello',
            onStreamingChunk: c => chunks.push(c),
            onSessionCreated: id => created.push(id),
        });
        expect(result.success).toBe(true);
        expect(result.response).toBe('Echo: hello');
        expect(result.sessionId).toMatch(/^mock-/);
        expect(created).toEqual([result.sessionId]);
        expect(chunks).toEqual(['Echo: ', 'hello', '']);
    });

    it('separates notes written around a tool call without splitting a note', async () => {
        const chunks: string[] = [];
        const result = await service().sendMessage({ prompt: 'NOTES', onStreamingChunk: c => chunks.push(c) });
        expect(chunks.join('')).toBe('First note.\n\nSecond note.');
        expect(result.response).toBe('First note.\n\nSecond note.');
    });

    it('passes model and effort to the agent through the spec args', async () => {
        const result = await service().sendMessage({ prompt: 'INFO', model: 'gpt-x', reasoningEffort: 'high' });
        expect(JSON.parse(result.response!).argv).toEqual(['--model', 'gpt-x', '--effort', 'high']);
        expect(result.effectiveModel).toBe('gpt-x');
    });

    it('uses the working directory as the session cwd', async () => {
        const dir = fs.realpathSync(os.tmpdir());
        const result = await service().sendMessage({ prompt: 'INFO', workingDirectory: dir });
        expect(JSON.parse(result.response!).cwd).toBe(dir);
    });

    it('continues a conversation with session/load and hides the replayed history', async () => {
        const svc = service();
        const first = await svc.sendMessage({ prompt: 'hello' });
        const chunks: string[] = [];
        const second = await svc.sendMessage({ prompt: 'INFO', sessionId: first.sessionId, onStreamingChunk: c => chunks.push(c) });
        expect(second.success).toBe(true);
        expect(second.sessionId).toBe(first.sessionId);
        const info = JSON.parse(second.response!);
        expect(info.sessionId).toBe(first.sessionId);
        expect(info.turns).toBe(2);
        expect(chunks.join('')).not.toContain('REPLAYED');
    });

    it('starts a new session when load fails, unless resume is strict', async () => {
        const svc = service();
        const fallback = await svc.sendMessage({ prompt: 'hi', sessionId: 'unknown-session' });
        expect(fallback.success).toBe(true);
        expect(fallback.sessionId).not.toBe('unknown-session');

        const strict = await svc.sendMessage({ prompt: 'hi', sessionId: 'unknown-session', strictSessionResume: true });
        expect(strict.success).toBe(false);
        expect(strict.error).toContain('Session not found');
    });

    it('refuses a strict resume when the agent cannot load sessions', async () => {
        const result = await service({ env: { MOCK_ACP_NO_LOAD: '1' } })
            .sendMessage({ prompt: 'hi', sessionId: 'mock-1', strictSessionResume: true });
        expect(result.success).toBe(false);
        expect(result.error).toContain('cannot resume sessions');
    });

    it('sends the system message as systemPrompt when supported', async () => {
        const result = await service({ env: { MOCK_ACP_SYSTEM_PROMPT: '1' } })
            .sendMessage({ prompt: 'INFO', systemMessage: { mode: 'append', content: 'Be brief.' } });
        const info = JSON.parse(result.response!);
        expect(info.systemPrompt).toBe('Be brief.');
        expect(info.prompt).toBe('INFO');
    });

    it('starts the agent with the chat environment variables', async () => {
        const result = await service()
            .sendMessage({ prompt: 'INFO', systemMessage: { mode: 'append', content: 'Be brief.' }, environmentVariables: { MOCK_ACP_SYSTEM_PROMPT: '1' } });
        expect(JSON.parse(result.response!).systemPrompt).toBe('Be brief.');
    });

    it('prepends the system message to the first prompt otherwise', async () => {
        const result = await service().sendMessage({ prompt: 'INFO', systemMessage: { mode: 'append', content: 'Be brief.' } });
        const info = JSON.parse(result.response!);
        expect(info.systemPrompt).toBeNull();
        expect(info.prompt).toContain('<system>\nBe brief.\n</system>');
    });

    it('maps tool calls to tool events and the result', async () => {
        const events: ToolEvent[] = [];
        const result = await service().sendMessage({ prompt: 'TOOL', onToolEvent: e => events.push(e) });
        expect(events.map(e => e.type)).toEqual(['tool-start', 'tool-progress', 'tool-complete']);
        expect(events[0]).toMatchObject({ toolCallId: 't1', toolName: 'bash', parameters: { command: 'ls' } });
        expect(events[1].progressMessage).toBe('line2');
        expect(events[2].result).toBe('line1\nline2\ndone');
        const toolCalls = (result as { toolCalls?: Array<{ status: string }> }).toolCalls;
        expect(toolCalls?.[0].status).toBe('completed');
    });

    it('reports failed tool calls', async () => {
        const events: ToolEvent[] = [];
        await service().sendMessage({ prompt: 'TOOLFAIL', onToolEvent: e => events.push(e) });
        expect(events.at(-1)).toMatchObject({ type: 'tool-failed', error: 'boom' });
    });

    it('denies permission requests without a handler', async () => {
        const result = await service().sendMessage({ prompt: 'PERMISSION' });
        expect(result.response).toBe('permission:no');
    });

    it('asks the permission handler with a shell request and picks the matching option', async () => {
        const seen: Array<{ kind: string; fullCommandText?: string; toolCallId?: string }> = [];
        const result = await service().sendMessage({
            prompt: 'PERMISSION',
            onPermissionRequest: request => {
                seen.push(request as never);
                return approveAllPermissions(request, { sessionId: '' });
            },
        });
        expect(seen).toEqual([expect.objectContaining({ kind: 'shell', fullCommandText: 'rm -rf build', toolCallId: 'p1' })]);
        expect(result.response).toBe('permission:yes');
    });

    it('prefers allow_always for session-wide approvals', async () => {
        const result = await service().sendMessage({ prompt: 'PERMISSION', onPermissionRequest: () => ({ kind: 'approve-for-session' } as never) });
        expect(result.response).toBe('permission:always');
    });

    it('denies when the permission handler throws', async () => {
        const result = await service().sendMessage({
            prompt: 'PERMISSION',
            onPermissionRequest: () => { throw new Error('handler broke'); },
        });
        expect(result.response).toBe('permission:no');
    });

    it('records the permission on the tool call', async () => {
        const result = await service().sendMessage({ prompt: 'PERMISSION', onPermissionRequest: approveAllPermissions });
        const call = result.toolCalls?.find(c => c.id === 'p1');
        expect(call?.permissionRequest?.kind).toBe('shell');
        expect(call?.permissionResult?.approved).toBe(true);
    });

    it('does not idle-time out while a permission prompt is pending', async () => {
        const result = await service().sendMessage({
            prompt: 'PERMISSION',
            idleTimeoutMs: 100,
            onPermissionRequest: request => new Promise(resolve => setTimeout(() => resolve(approveAllPermissions(request, { sessionId: '' })), 400)),
        });
        expect(result.response).toBe('permission:yes');
    });

    it('reports usage updates', async () => {
        const result = await service().sendMessage({ prompt: 'USAGE' });
        expect(result.tokenUsage).toMatchObject({ currentTokens: 1234, tokenLimit: 200000, cost: 0.5 });
    });

    it('merges usage the spec tracks outside ACP over usage updates', async () => {
        const tracked = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 0, totalTokens: 120, turnCount: 2, actualUsdCost: 0.01 };
        const seen: Array<[string, string | undefined]> = [];
        const result = await service({
            trackUsage: async (sessionId, launch) => {
                seen.push([sessionId, launch.model]);
                return { read: async () => tracked };
            },
        }).sendMessage({ prompt: 'USAGE', model: 'm1' });
        expect(seen).toEqual([[result.sessionId, 'm1']]);
        expect(result.tokenUsage).toMatchObject({ ...tracked, tokenLimit: 200000, cost: 0.5 });
    });

    it('reports tracked usage mid-turn through onTokenUsage', async () => {
        let reads = 0;
        const midTurn: unknown[] = [];
        const result = await service({
            trackUsage: async () => ({
                read: async () => {
                    reads += 1;
                    return { inputTokens: reads, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: reads, turnCount: 1 };
                },
            }),
        }).sendMessage({ prompt: 'SLOW', onTokenUsage: usage => midTurn.push(usage) });
        expect(result.success).toBe(true);
        expect(midTurn.length).toBeGreaterThan(0);
        expect(result.tokenUsage?.inputTokens).toBe(reads);
    });

    it('reports compactions the spec tracks once each, mid-turn and at turn end', async () => {
        let compacted = false;
        const events: unknown[] = [];
        const result = await service({
            trackUsage: async () => ({
                read: async () => undefined,
                compactions: async () => {
                    const found = compacted
                        ? [{ id: 'c1', phase: 'completed' as const, trigger: 'threshold' as const, tokensBefore: 9, tokensAfter: 3 }]
                        : [];
                    compacted = true;
                    return found;
                },
            }),
        }).sendMessage({ prompt: 'SLOW', onTokenUsage: () => {}, onCompaction: event => events.push(event) });
        expect(result.success).toBe(true);
        expect(events).toEqual([{ id: 'c1', phase: 'completed', trigger: 'threshold', tokensBefore: 9, tokensAfter: 3 }]);
    });

    it('still answers when usage tracking fails', async () => {
        const failing = await service({ trackUsage: async () => { throw new Error('no journal'); } }).sendMessage({ prompt: 'hi' });
        expect(failing).toMatchObject({ success: true, response: 'Echo: hi' });
        expect(failing.tokenUsage).toBeUndefined();
        const badRead = await service({ trackUsage: async () => ({ read: async () => { throw new Error('gone'); } }) }).sendMessage({ prompt: 'hi' });
        expect(badRead).toMatchObject({ success: true, response: 'Echo: hi' });
        expect(badRead.tokenUsage).toBeUndefined();
    });

    it('sends image attachments inline and lists other attachments', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-test-'));
        const image = path.join(dir, 'shot.png');
        fs.writeFileSync(image, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        try {
            const result = await service().sendMessage({
                prompt: 'INFO',
                attachments: [
                    { type: 'file', path: image, displayName: 'shot.png' },
                    { type: 'directory', path: dir, displayName: 'dir' },
                ],
            });
            const info = JSON.parse(result.response!);
            expect(info.images).toBe(1);
            expect(info.prompt).toContain(`- ${dir}`);
            expect(info.prompt).not.toContain('shot.png');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('passes MCP servers the agent supports and skips the rest', async () => {
        const result = await service().sendMessage({
            prompt: 'INFO',
            mcpServers: {
                local: { command: 'node', args: ['server.js'] },
                remote: { type: 'http', url: 'https://example.test/mcp' },
                legacy: { type: 'sse', url: 'https://example.test/sse' },
                off: { command: 'node', enabled: false },
            },
        });
        expect(JSON.parse(result.response!).mcpServers).toEqual(['local', 'remote']);
    });

    it.each([
        { env: {}, type: 'http' },
        { env: { MOCK_ACP_NO_HTTP: '1' }, type: 'stdio' },
    ])('exposes CoC tools through the LLM-tools MCP bridge over $type', async ({ env, type }) => {
        const result = await service({ env }).sendMessage({
            prompt: 'INFO',
            tools: [{ name: 'coc_echo', description: 'echo', parameters: { type: 'object', properties: {} }, handler: () => 'ok' }],
        });
        const info = JSON.parse(result.response!);
        expect(info.mcpServers).toEqual(['coc_llm_tools']);
        expect(info.mcpServerTypes).toEqual([type]);
    });

    it('surfaces prompt errors', async () => {
        const result = await service().sendMessage({ prompt: 'ERROR' });
        expect(result.success).toBe(false);
        expect(result.error).toContain('mock failure');
    });

    it('fails cleanly when the agent process dies mid-turn', async () => {
        const result = await service().sendMessage({ prompt: 'CRASH' });
        expect(result.success).toBe(false);
        expect(result.error).toContain('agent process exited');
    });

    it('rejects read-only directories it cannot enforce', async () => {
        const result = await service().sendMessage({ prompt: 'hi', readOnlyDirectories: [os.tmpdir()] });
        expect(result.success).toBe(false);
        expect(result.error).toContain('read-only');
    });
});

describe('AcpSDKService cancellation and timeouts', () => {
    async function startHangingTurn(svc: AcpSDKService, extra: Parameters<AcpSDKService['sendMessage']>[0] = { prompt: '' }) {
        let sessionId = '';
        let started!: () => void;
        const ready = new Promise<void>(r => { started = r; });
        const turn = svc.sendMessage({
            ...extra,
            prompt: 'HANG',
            onSessionCreated: id => { sessionId = id; },
            onStreamingChunk: () => started(),
        });
        await ready;
        return { turn, sessionId: () => sessionId };
    }

    it('soft abort sends session/cancel and settles as aborted', async () => {
        const svc = service();
        const { turn, sessionId } = await startHangingTurn(svc);
        expect(svc.hasActiveSession(sessionId())).toBe(true);
        expect(svc.getActiveSessionCount()).toBe(1);
        await expect(svc.softAbortSession(sessionId())).resolves.toBe(true);
        const result = await turn;
        expect(result).toMatchObject({ success: false, error: 'Request aborted' });
        expect(svc.hasActiveSession(sessionId())).toBe(false);
    });

    it('hard abort kills the agent', async () => {
        const svc = service();
        const { turn, sessionId } = await startHangingTurn(svc);
        await expect(svc.abortSession(sessionId())).resolves.toBe(true);
        expect((await turn).error).toBe('Request aborted');
        await expect(svc.abortSession(sessionId())).resolves.toBe(false);
    });

    it('honours the abort signal', async () => {
        const controller = new AbortController();
        const { turn } = await startHangingTurn(service(), { prompt: '', signal: controller.signal });
        controller.abort();
        expect((await turn).error).toBe('Request aborted');
    });

    it('aborts before the prompt when the signal fires while the session opens', async () => {
        const controller = new AbortController();
        const result = await service().sendMessage({
            prompt: 'hello',
            signal: controller.signal,
            onToolInventory: async () => { controller.abort(); },
        });
        expect(result.success).toBe(false);
        expect(result.error).toBe('Request aborted');
        expect(result.sessionId).toBeTruthy();
    });

    it('fails an idle turn with the idle-timeout message', async () => {
        const result = await service().sendMessage({ prompt: 'HANG', idleTimeoutMs: 200 });
        expect(result.success).toBe(false);
        expect(result.error).toContain('idle-timed out');
    });

    it('fails a turn past its wall-clock timeout', async () => {
        const result = await service().sendMessage({ prompt: 'HANG', timeoutMs: 200 });
        expect(result.success).toBe(false);
        expect(result.error).toContain('timed out after 200ms');
    });
});

describe('AcpSDKService unsupported operations and transform', () => {
    it('reports rewind, compact, fork and steer as unsupported', async () => {
        const svc = service();
        await expect(svc.rewindSession('s', 'e')).rejects.toBeInstanceOf(RewindUnsupportedError);
        await expect(svc.compactSession('s')).rejects.toBeInstanceOf(CompactUnsupportedError);
        await expect(svc.forkSession('s')).rejects.toThrow('not supported');
        await expect(svc.steerSession('s', 'x')).resolves.toBe(false);
    });

    it('transform runs one isolated turn', async () => {
        const result = await service().transform('rewrite me');
        expect(result).toMatchObject({ success: true, text: 'Echo: rewrite me' });
    });

    it('transform denies permissions by default', async () => {
        const result = await service().transform('PERMISSION');
        expect(result.text).toBe('permission:no');
    });

    it('refuses work after dispose', async () => {
        const svc = service();
        svc.dispose();
        expect((await svc.sendMessage({ prompt: 'hi' })).success).toBe(false);
        expect((await svc.isAvailable()).available).toBe(false);
    });
});

describe('AcpSDKService with coc-server as the turn owner', () => {
    it('fails, never running the agent here, when coc-server is not there', async () => {
        const mark = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'acp-owner-')), 'ran');
        const svc = new AcpSDKService({
            provider: 'mock-acp',
            displayName: 'Mock ACP',
            command: process.execPath,
            args: ['-e', `require('fs').writeFileSync(${JSON.stringify(mark)}, '')`],
        }, { turnOwner: 'server' });
        services.push(svc);
        const reason = 'ACP turn could not run in coc-server (COC_TURN_OWNER_ACP=server): coc-server internal channel is not configured (not running behind coc-server)';
        await expect(svc.sendMessage({ prompt: 'hello' })).resolves.toMatchObject({ success: false, error: `Mock ACP error: ${reason}` });
        await expect(svc.isAvailable()).resolves.toEqual({ available: false, error: `Mock ACP is not available: ${reason}` });
        expect(fs.existsSync(mark)).toBe(false);
    });
});
