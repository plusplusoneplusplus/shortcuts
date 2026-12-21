/**
 * Unit tests for RequestRunner.send() and RequestRunner.transform().
 * Tests are isolated from CopilotSDKService by injecting mock dependencies.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { RequestRunner } from '../../src/request-runner';
import { resolveReasoningSelection } from '@plusplusoneplusplus/coc-shared/models/model-reasoning';
import { denyAllPermissions } from '../../src/types';
import { SessionManager } from '../../src/session-manager';
import { createMockSession, createStreamingMockSession, eventDrivenSession } from '../helpers/mock-sdk';
import { DEFAULT_AI_TIMEOUT_MS, DEFAULT_AI_IDLE_TIMEOUT_MS } from '../../src/timeout-defaults';
import { loadEffectiveMcpConfig } from '../../src/mcp-config-loader';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import pino from 'pino';
import { initSDKLogger, resetSDKLogger } from '../../src/logger';
import type { CopilotSessionConfig as SessionConfig } from '../../src/copilot-cli/client';



vi.mock('../../src/mcp-config-loader', () => ({
    loadEffectiveMcpConfig: vi.fn().mockReturnValue({ success: true, fileExists: false, mcpServers: {}, configPath: '' }),
}));

beforeEach(() => {
    vi.mocked(loadEffectiveMcpConfig).mockReset();
    vi.mocked(loadEffectiveMcpConfig).mockReturnValue({ success: true, fileExists: false, mcpServers: {}, configPath: '' });
});

// ============================================================================
// Helpers
// ============================================================================

function makeRunner(overrides?: {
    isAvailable?: () => Promise<any>;
    createClient?: (cwd?: string) => Promise<any>;
}) {
    const sessionManager = new SessionManager();
    const mockSession = createMockSession();
    const mockClient = {
        start: vi.fn().mockResolvedValue(undefined),
        createSession: vi.fn().mockResolvedValue(mockSession),
        resumeSession: vi.fn().mockResolvedValue(mockSession),
        stop: vi.fn().mockResolvedValue(undefined),
    };

    const isAvailable = overrides?.isAvailable ?? vi.fn().mockResolvedValue({ available: true, sdkPath: '/fake/sdk' });
    const createClient = overrides?.createClient ?? vi.fn().mockResolvedValue(mockClient);

    const runner = new RequestRunner(isAvailable, createClient, sessionManager, DEFAULT_AI_TIMEOUT_MS, DEFAULT_AI_IDLE_TIMEOUT_MS);
    return { runner, sessionManager, mockClient, mockSession, isAvailable, createClient };
}

// ============================================================================
// send() — availability check
// ============================================================================

describe('RequestRunner.send() — tool inventory startup', () => {
    it.each([undefined, 'existing-session'])('captures after initialization and before inference for session %s', async sessionId => {
        const { runner, mockSession } = makeRunner();
        const order: string[] = [];
        const initializeAndValidate = vi.fn(async () => { order.push('initialize'); return {}; });
        const getCurrentMetadata = vi.fn(async () => ({ tools: [{ name: 'unused_tool', description: 'Unused', input_schema: { type: 'object' } }] }));
        Object.assign(mockSession, { rpc: { mode: { set: vi.fn(async () => { order.push('mode'); }) }, tools: { initializeAndValidate, getCurrentMetadata } } });
        mockSession.sendAndWait.mockImplementation(async () => { order.push('send'); return { data: { content: 'reply' } }; });
        const onToolInventory = vi.fn(async inventory => {
            order.push('capture');
            expect(inventory.tools).toEqual([{ name: 'unused_tool', source: 'builtin', description: 'Unused', inputSchema: { type: 'object' } }]);
        });
        const result = await runner.send({ prompt: 'test', sessionId, mode: 'interactive', loadDefaultMcpConfig: false, onToolInventory });
        expect(result.success).toBe(true);
        expect(order).toEqual(['mode', 'initialize', 'capture', 'send']);
        expect(onToolInventory).toHaveBeenCalledTimes(1);
    });

    it('reports unavailable discovery without failing the turn or listing configured tools', async () => {
        const { runner } = makeRunner();
        const onToolInventory = vi.fn();
        const result = await runner.send({ prompt: 'test', loadDefaultMcpConfig: false, tools: [{ name: 'configured' }], onToolInventory });
        expect(result.success).toBe(true);
        expect(onToolInventory.mock.calls[0][0].tools).toEqual([]);
        expect(onToolInventory.mock.calls[0][0].categories.every((c: { status: string }) => c.status === 'unavailable')).toBe(true);
    });

    it('does not query discovery when the caller does not request capture', async () => {
        const { runner, mockSession } = makeRunner();
        const initializeAndValidate = vi.fn();
        Object.assign(mockSession, { rpc: { tools: { initializeAndValidate } } });
        expect((await runner.send({ prompt: 'test', loadDefaultMcpConfig: false })).success).toBe(true);
        expect(initializeAndValidate).not.toHaveBeenCalled();
    });
});

describe('RequestRunner.send() — native compaction drain', () => {
    it.each([undefined, 'existing-session'])('reports the terminal compaction before releasing session %s', async sessionId => {
        const { runner, mockClient } = makeRunner();
        const { session, dispatchEvent, handlers } = createStreamingMockSession(sessionId);
        mockClient.createSession.mockResolvedValue(session);
        mockClient.resumeSession.mockResolvedValue(session);
        const onCompaction = vi.fn();
        const run = runner.send({ prompt: 'test', sessionId, streaming: true, loadDefaultMcpConfig: false, onCompaction });
        await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
        dispatchEvent({ type: 'session.compaction_start', data: { compactionAttemptId: 'a1', trigger: 'threshold' } });
        dispatchEvent({ type: 'assistant.message', data: { content: 'done' } });
        dispatchEvent({ type: 'session.idle' });
        await Promise.resolve();
        expect(session.disconnect).not.toHaveBeenCalled();
        expect(mockClient.stop).not.toHaveBeenCalled();
        dispatchEvent({ type: 'session.compaction_complete', data: {
            compactionAttemptId: 'a1', trigger: 'threshold', success: true, postCompactionTokens: 40_000,
        } });
        await expect(run).resolves.toMatchObject({ success: true, response: 'done', sessionId: session.sessionId });
        expect(onCompaction.mock.calls.map(([event]) => event.phase)).toEqual(['started', 'completed']);
        expect(session.disconnect).toHaveBeenCalledOnce();
        expect(mockClient.stop).toHaveBeenCalledOnce();
        expect(handlers).toHaveLength(0);
    });
});

describe('RequestRunner.send() — shells left running after the turn', () => {
    it('reports running shells with their pid once the turn ends, marked afterTurn', async () => {
        const { runner, mockClient } = makeRunner();
        const { session, dispatchEvent } = createStreamingMockSession('bg-session');
        const list = vi.fn(async () => ({ tasks: [{ type: 'shell', id: 'sh1', status: 'running', description: 'Uninstall .NET', command: 'x', pid: 777 }] }));
        Object.assign(session, { rpc: { tasks: { list } } });
        mockClient.createSession.mockResolvedValue(session);
        mockClient.resumeSession.mockResolvedValue(session);
        const onBackgroundTasksChanged = vi.fn();
        const run = runner.send({ prompt: 'uninstall', sessionId: 'bg-session', streaming: true, loadDefaultMcpConfig: false, onBackgroundTasksChanged });
        await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
        dispatchEvent({ type: 'assistant.message', data: { content: 'Started; approve the next step.' } });
        expect(list).not.toHaveBeenCalled();
        dispatchEvent({ type: 'session.idle' });
        await expect(run).resolves.toMatchObject({ success: true });
        expect(onBackgroundTasksChanged).toHaveBeenLastCalledWith({
            backgroundAgents: [],
            backgroundShells: [{ id: 'sh1', type: 'shell', pid: 777, description: 'Uninstall .NET' }],
            backgroundTotalActive: 1,
            backgroundWaitingForDrain: false,
            afterTurn: true,
        });
    });

    it('reports nothing when no shell is left running', async () => {
        const { runner, mockClient } = makeRunner();
        const { session, dispatchEvent } = createStreamingMockSession('bg-none');
        Object.assign(session, { rpc: { tasks: { list: vi.fn(async () => ({ tasks: [] })) } } });
        mockClient.createSession.mockResolvedValue(session);
        mockClient.resumeSession.mockResolvedValue(session);
        const onBackgroundTasksChanged = vi.fn();
        const run = runner.send({ prompt: 'hi', sessionId: 'bg-none', streaming: true, loadDefaultMcpConfig: false, onBackgroundTasksChanged });
        await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
        dispatchEvent({ type: 'assistant.message', data: { content: 'hello' } });
        dispatchEvent({ type: 'session.idle' });
        await expect(run).resolves.toMatchObject({ success: true });
        expect(onBackgroundTasksChanged).not.toHaveBeenCalled();
    });
});

describe('RequestRunner.send() — autopilot no-progress guard', () => {
    it('stops autopilot continuations after a nudge that only repeats text, and re-enables them next request', async () => {
        const { runner, mockClient } = makeRunner();
        const { session, dispatchEvent, handlers } = createStreamingMockSession('guarded-session');
        const update = vi.fn(async () => ({ success: true }));
        Object.assign(session, { rpc: { mode: { set: vi.fn(async () => undefined) }, options: { update } } });
        mockClient.createSession.mockResolvedValue(session);
        mockClient.resumeSession.mockResolvedValue(session);

        const run = runner.send({ prompt: 'what are you waiting for', sessionId: 'guarded-session', mode: 'autopilot', streaming: true, loadDefaultMcpConfig: false });
        await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
        dispatchEvent({ type: 'user.message', data: { content: 'what are you waiting for' } });
        dispatchEvent({ type: 'assistant.message', data: { content: 'Waiting for the sandbox approval.' } });
        dispatchEvent({ type: 'user.message', data: { content: 'continue', isAutopilotContinuation: true } });
        dispatchEvent({ type: 'assistant.message', data: { content: 'Waiting for the sandbox approval.' } });
        expect(update).toHaveBeenCalledWith({ autopilot: { continuationEnabled: false } });
        dispatchEvent({ type: 'session.idle' });
        await expect(run).resolves.toMatchObject({ success: true });
        expect(handlers).toHaveLength(0);

        const next = runner.send({ prompt: 'go on', sessionId: 'guarded-session', mode: 'autopilot', streaming: true, loadDefaultMcpConfig: false });
        await vi.waitFor(() => expect(session.send).toHaveBeenCalledTimes(2));
        expect(update).toHaveBeenLastCalledWith({ autopilot: { continuationEnabled: true } });
        dispatchEvent({ type: 'assistant.message', data: { content: 'ok' } });
        dispatchEvent({ type: 'session.idle' });
        await expect(next).resolves.toMatchObject({ success: true });
    });

    it('does not touch autopilot options outside autopilot mode', async () => {
        const { runner, mockClient } = makeRunner();
        const { session, dispatchEvent } = createStreamingMockSession();
        const update = vi.fn(async () => ({ success: true }));
        Object.assign(session, { rpc: { options: { update } } });
        mockClient.createSession.mockResolvedValue(session);
        const run = runner.send({ prompt: 'q', mode: 'interactive', streaming: true, loadDefaultMcpConfig: false });
        await vi.waitFor(() => expect(session.send).toHaveBeenCalledOnce());
        dispatchEvent({ type: 'user.message', data: { isAutopilotContinuation: true } });
        dispatchEvent({ type: 'assistant.message', data: { content: 'a' } });
        dispatchEvent({ type: 'session.idle' });
        await run;
        expect(update).not.toHaveBeenCalled();
    });
});

describe('RequestRunner.send() — availability', () => {
    it('returns failure when SDK is not available', async () => {
        const { runner } = makeRunner({
            isAvailable: vi.fn().mockResolvedValue({ available: false, error: 'SDK not found' }),
        });

        const result = await runner.send({ prompt: 'test', loadDefaultMcpConfig: false });

        expect(result.success).toBe(false);
        expect(result.error).toContain('SDK not found');
    });

    it('uses default "Copilot SDK is not available" when availability has no error field', async () => {
        const { runner } = makeRunner({
            isAvailable: vi.fn().mockResolvedValue({ available: false }),
        });

        const result = await runner.send({ prompt: 'test', loadDefaultMcpConfig: false });
        expect(result.success).toBe(false);
        expect(result.error).toContain('not available');
    });
});

describe('RequestRunner.send() — resolved reasoning effort', () => {
    it.each([undefined, 'existing-session'])('omits SDK-disabled effort on create/resume %s', async sessionId => {
        const selection = resolveReasoningSelection({
            modelId: 'gemini-4-argon',
            model: {
                id: 'gemini-4-argon',
                name: 'Gemini',
                capabilities: {
                    supports: { vision: false, reasoningEffort: false, reasoning_effort: ['low', 'medium', 'high'] },
                    limits: { max_context_window_tokens: 200_000 },
                },
            },
        });
        const { runner, mockClient, mockSession } = makeRunner();
        expect((await runner.send({
            prompt: 'test', model: selection.modelId, reasoningEffort: selection.reasoningEffort,
            sessionId, loadDefaultMcpConfig: false,
        })).success).toBe(true);
        const config = sessionId ? mockClient.resumeSession.mock.calls[0][1] : mockClient.createSession.mock.calls[0][0];
        expect(config.model).toBe('gemini-4-argon');
        expect(config).not.toHaveProperty('reasoningEffort');
        expect(mockSession.setModel).not.toHaveBeenCalled();
    });

    it.each([undefined, 'existing-session'])('passes supported effort through setModel on create/resume %s', async sessionId => {
        const selection = resolveReasoningSelection({
            modelId: 'gpt-5',
            requestedEffort: 'medium',
            model: { id: 'gpt-5', name: 'GPT-5', supportedReasoningEfforts: ['low', 'medium', 'high'] },
        });
        const { runner, mockSession } = makeRunner();
        expect((await runner.send({
            prompt: 'test', model: selection.modelId, reasoningEffort: selection.reasoningEffort,
            sessionId, loadDefaultMcpConfig: false,
        })).success).toBe(true);
        expect(mockSession.setModel).toHaveBeenCalledWith('gpt-5', { reasoningEffort: 'medium' });
    });
});

// ============================================================================
// send() — happy path (non-streaming)
// ============================================================================

describe('RequestRunner.send() — host MCP authentication', () => {
    afterEach(() => resetSDKLogger());

    it.each([undefined, 'existing-session'])('forwards the handler without overriding client OAuth storage for session %s', async (sessionId) => {
        const { runner, mockClient } = makeRunner();
        const onMcpAuthRequest: SessionConfig['onMcpAuthRequest'] = vi.fn().mockResolvedValue({ accessToken: 'fixture-access-token' });
        const result = await runner.send({
            prompt: 'test', sessionId, onMcpAuthRequest, loadDefaultMcpConfig: false,
        });
        expect(result.success).toBe(true);
        const config = sessionId
            ? mockClient.resumeSession.mock.calls[0][1]
            : mockClient.createSession.mock.calls[0][0];
        expect(config.onMcpAuthRequest).toBe(onMcpAuthRequest);
        expect(config).not.toHaveProperty('mcpOAuthTokenStorage');
        expect(onMcpAuthRequest).not.toHaveBeenCalled();
    });

    it('keeps host authentication on resume fallback', async () => {
        const { runner, mockClient } = makeRunner();
        mockClient.resumeSession.mockRejectedValueOnce(new Error('Session not found'));
        const onMcpAuthRequest: SessionConfig['onMcpAuthRequest'] = vi.fn().mockReturnValue({ kind: 'cancelled' });
        const result = await runner.send({
            prompt: 'test', sessionId: 'missing-session', onMcpAuthRequest, loadDefaultMcpConfig: false,
        });
        expect(result.success).toBe(true);
        expect(mockClient.createSession).toHaveBeenCalledWith(expect.objectContaining({
            onMcpAuthRequest,
        }));
        expect(mockClient.resumeSession.mock.calls[0][1]).not.toHaveProperty('mcpOAuthTokenStorage');
        expect(mockClient.createSession.mock.calls[0][0]).not.toHaveProperty('mcpOAuthTokenStorage');
    });

    it.each([undefined, 'existing-session'])('routes managed identities during create/resume %s without waiting for readiness', async sessionId => {
        const { runner, mockClient, mockSession } = makeRunner();
        const onMcpAuthRequest = vi.fn().mockResolvedValue({ accessToken: 'fixture-access-token' });
        const create = async (config: SessionConfig) => {
            expect(await config.onMcpAuthRequest!({
                requestId: 'managed-request', serverName: 'managed', serverUrl: 'https://example.test/managed', reason: 'initial',
            }, { sessionId: mockSession.sessionId })).toEqual({ accessToken: 'fixture-access-token' });
            expect(await config.onMcpAuthRequest!({
                requestId: 'wrong-request', serverName: 'managed', serverUrl: 'https://example.test/wrong', reason: 'initial',
            }, { sessionId: mockSession.sessionId })).toEqual({ kind: 'cancelled' });
            return mockSession;
        };
        mockClient.createSession.mockImplementation(create);
        mockClient.resumeSession.mockImplementation((_id, config) => create(config));
        expect((await runner.send({
            prompt: 'test', sessionId, onMcpAuthRequest,
            managedMcpAuthServers: { managed: 'https://example.test/managed' }, loadDefaultMcpConfig: false,
        })).success).toBe(true);
        expect(onMcpAuthRequest).toHaveBeenCalledOnce();
        const config = sessionId ? mockClient.resumeSession.mock.calls[0][1] : mockClient.createSession.mock.calls[0][0];
        expect(config).not.toHaveProperty('mcpOAuthTokenStorage');
        expect(config).not.toHaveProperty('managedMcpAuthServers');
    });

    it('requires a host callback for managed identities', async () => {
        const { runner, mockClient } = makeRunner();
        const result = await runner.send({
            prompt: 'test', managedMcpAuthServers: { managed: 'https://example.test/managed' }, loadDefaultMcpConfig: false,
        });
        expect(result.success).toBe(false);
        expect(result.error).toContain('requires onMcpAuthRequest');
        expect(mockClient.createSession).not.toHaveBeenCalled();
    });

    it('never probes managed names or URLs and delegates generic pending requests before login', async () => {
        const { runner, mockClient, mockSession } = makeRunner();
        const login = vi.fn().mockResolvedValue({ authorizationUrl: 'https://example.test/authorize' });
        const cancel = vi.fn().mockResolvedValue({ success: true });
        Object.assign(mockSession, { rpc: { mcp: { oauth: { login, handlePendingRequest: cancel } } } });
        const onMcpAuthRequest = vi.fn();
        const onMcpOAuthRequired = vi.fn();
        vi.mocked(loadEffectiveMcpConfig).mockReturnValue({
            success: true, fileExists: false, configPath: '',
            mcpServers: {
                managed: { type: 'http', url: 'https://example.test/wrong', tools: ['*'] },
                alias: { type: 'http', url: 'https://example.test/managed', tools: ['*'] },
                generic: { type: 'http', url: 'https://example.test/generic', tools: ['*'] },
            },
        });
        mockClient.createSession.mockImplementation(async (config: SessionConfig) => {
            expect(config.onMcpAuthRequest!({
                requestId: 'generic-request', serverName: 'generic', serverUrl: 'https://example.test/generic', reason: 'initial',
            }, { sessionId: mockSession.sessionId })).toEqual({ kind: 'cancelled' });
            return mockSession;
        });
        await runner.send({
            prompt: 'test', onMcpAuthRequest, onMcpOAuthRequired,
            managedMcpAuthServers: { managed: 'https://example.test/managed' },
        });
        expect(cancel).toHaveBeenCalledOnce();
        expect(login).toHaveBeenCalledExactlyOnceWith({ serverName: 'generic' });
        expect(cancel.mock.invocationCallOrder[0]).toBeLessThan(login.mock.invocationCallOrder[0]);
        expect(onMcpAuthRequest).not.toHaveBeenCalled();
        expect(onMcpOAuthRequired).toHaveBeenCalledWith(expect.objectContaining({ serverName: 'generic' }));
    });

    it.each([undefined, 'existing-session'])('leaves default session %s configuration unchanged', async (sessionId) => {
        const { runner, mockClient } = makeRunner();
        await runner.send({ prompt: 'test', sessionId, loadDefaultMcpConfig: false });
        const config = sessionId
            ? mockClient.resumeSession.mock.calls[0][1]
            : mockClient.createSession.mock.calls[0][0];
        expect(Object.keys(config)).toEqual(['onPermissionRequest']);
        expect(config).not.toHaveProperty('onMcpAuthRequest');
        expect(config).not.toHaveProperty('mcpOAuthTokenStorage');
    });

    it('does not serialize the callback or host tokens into debug logs', async () => {
        const logs: string[] = [];
        initSDKLogger(pino({ level: 'debug' }, { write: (chunk: string) => { logs.push(chunk); } }));
        const onMcpAuthRequest: SessionConfig['onMcpAuthRequest'] = vi.fn().mockReturnValue({ accessToken: 'fixture-access-token' });
        const serializeCallback = vi.fn().mockReturnValue({ accessToken: 'fixture-access-token' });
        Object.assign(onMcpAuthRequest, { toJSON: serializeCallback });
        const { runner } = makeRunner();
        await runner.send({
            prompt: 'test', onMcpAuthRequest, managedMcpAuthServers: { managed: 'https://example.test/managed' },
            loadDefaultMcpConfig: false,
        });
        expect(serializeCallback).not.toHaveBeenCalled();
        expect(logs.join('')).not.toContain('onMcpAuthRequest');
        expect(logs.join('')).not.toContain('fixture-access-token');
        expect(logs.join('')).toContain('Creating session');
    });
});

describe('RequestRunner.send() — non-streaming path', () => {
    it.each(['create', 'resume', 'resume-fallback'])('binds %s to the existing restored directory, not the client or session default', async mode => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'restored-session-'));
        const cwd = path.join(tmp, 'restored');
        fs.mkdirSync(cwd);
        const { runner, mockClient, mockSession } = makeRunner();
        const check = (config: SessionConfig) => {
            expect(config.workingDirectory).toBe(cwd);
            expect(fs.statSync(config.workingDirectory!).isDirectory()).toBe(true);
        };
        mockClient.createSession.mockImplementation(async config => { check(config); return mockSession; });
        mockClient.resumeSession.mockImplementation(async (id, config) => {
            check(config);
            if (mode === 'resume-fallback') throw new Error('Session no longer available');
            return mockSession;
        });
        try {
            expect((await runner.send({
                prompt: 'Continue', workingDirectory: cwd,
                sessionId: mode === 'create' ? undefined : 'saved-session', loadDefaultMcpConfig: false,
                skillDirectories: [], additionalDirectories: [],
            })).success).toBe(true);
            const config = mode === 'resume' ? mockClient.resumeSession.mock.calls[0][1] : mockClient.createSession.mock.calls[0][0];
            expect(config).toMatchObject({ workingDirectory: cwd, skillDirectories: [], instructionDirectories: [] });
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    it('reapplies newly protected roots before the next resumed turn on the same client', async () => {
        const { runner, mockClient, mockSession } = makeRunner();
        const updateOptions = vi.fn().mockResolvedValue({ success: true });
        (mockSession as any).rpc = {
            permissions: { paths: { add: vi.fn().mockResolvedValue({ success: true }) } },
            options: { update: updateOptions },
        };
        const group = path.resolve('group-fixture');
        const member = path.resolve('member-fixture');
        const first = await runner.send({
            prompt: 'first', client: mockClient as any, workingDirectory: group,
            additionalDirectories: [member], loadDefaultMcpConfig: false,
        });
        expect(first.success).toBe(true);
        expect(updateOptions).not.toHaveBeenCalled();
        const next = await runner.send({
            prompt: 'next', client: mockClient as any, workingDirectory: group,
            sessionId: first.sessionId, readOnlyDirectories: [member], loadDefaultMcpConfig: false,
        });
        expect(next.success).toBe(true);
        expect(mockClient.resumeSession).toHaveBeenCalled();
        expect(updateOptions).toHaveBeenCalledWith(expect.objectContaining({
            sandboxConfig: expect.objectContaining({
                enabled: true,
                userPolicy: { filesystem: expect.objectContaining({ readonlyPaths: [member] }) },
            }),
        }));
        expect(updateOptions.mock.invocationCallOrder[0]).toBeLessThan(mockSession.sendAndWait.mock.invocationCallOrder[1]);
        expect(mockClient.stop).not.toHaveBeenCalled();
    });

    it('applies writable external roots through the public session RPC without enabling a sandbox', async () => {
        const { runner, mockSession } = makeRunner();
        const addPath = vi.fn().mockResolvedValue({ success: true });
        const updateOptions = vi.fn();
        (mockSession as any).rpc = {
            permissions: { paths: { add: addPath } },
            options: { update: updateOptions },
        };

        const result = await runner.send({
            prompt: 'compare',
            workingDirectory: '/group',
            additionalDirectories: ['/writable'],
            loadDefaultMcpConfig: false,
        });

        expect(result.success).toBe(true);
        expect(addPath).toHaveBeenCalledWith({ path: path.resolve('/writable') });
        expect(updateOptions).not.toHaveBeenCalled();
    });

    it('applies protected roots through the public session RPC before sending', async () => {
        const { runner, mockClient, mockSession } = makeRunner();
        const addPath = vi.fn().mockResolvedValue({ success: true });
        const updateOptions = vi.fn().mockResolvedValue({ success: true });
        (mockSession as any).rpc = {
            permissions: { paths: { add: addPath } },
            options: { update: updateOptions },
        };

        await runner.send({
            prompt: 'compare',
            workingDirectory: '/group',
            additionalDirectories: ['/writable'],
            readOnlyDirectories: ['/reference'],
            loadDefaultMcpConfig: false,
        });

        expect(mockClient.createSession).toHaveBeenCalledWith(
            expect.not.objectContaining({
                sandboxConfig: expect.anything(),
                additionalDirectories: expect.anything(),
            }),
        );
        expect(addPath.mock.calls).toEqual([
            [{ path: path.resolve('/writable') }],
            [{ path: path.resolve('/reference') }],
        ]);
        expect(updateOptions).toHaveBeenCalledWith({
            sandboxConfig: {
                enabled: true,
                addCurrentWorkingDirectory: true,
                userPolicy: {
                    filesystem: {
                        readwritePaths: [
                            path.resolve('/writable'),
                            path.join(os.homedir(), '.coc'),
                            os.tmpdir(),
                        ],
                        readonlyPaths: [path.resolve('/reference')],
                    },
                },
            },
        });
        expect(updateOptions.mock.invocationCallOrder[0])
            .toBeLessThan(mockSession.sendAndWait.mock.invocationCallOrder[0]);
    });

    it('applies protected sandbox policy when resuming a session', async () => {
        const { runner, mockClient, mockSession } = makeRunner();
        const updateOptions = vi.fn().mockResolvedValue({ success: true });
        (mockSession as any).rpc = {
            permissions: { paths: { add: vi.fn().mockResolvedValue({ success: true }) } },
            options: { update: updateOptions },
        };

        await runner.send({
            prompt: 'follow up',
            sessionId: 'existing-session',
            additionalDirectories: ['/writable'],
            readOnlyDirectories: ['/reference'],
            loadDefaultMcpConfig: false,
        });

        expect(mockClient.resumeSession).toHaveBeenCalledWith('existing-session', expect.anything());
        expect(updateOptions).toHaveBeenCalledWith(expect.objectContaining({
            sandboxConfig: expect.objectContaining({ enabled: true }),
        }));
    });

    it('fails closed before sending when the runtime cannot apply sandbox policy', async () => {
        const { runner, mockSession } = makeRunner();
        (mockSession as any).rpc = {
            permissions: { paths: { add: vi.fn().mockResolvedValue({ success: true }) } },
            options: { update: vi.fn().mockResolvedValue({ success: false }) },
        };

        const result = await runner.send({
            prompt: 'compare',
            readOnlyDirectories: ['/reference'],
            loadDefaultMcpConfig: false,
        });

        expect(result.success).toBe(false);
        expect(result.error).toContain('directory access policy');
        expect(mockSession.sendAndWait).not.toHaveBeenCalled();
    });

    it('resolves relative policy roots from the session working directory', async () => {
        const { runner, mockSession } = makeRunner();
        const addPath = vi.fn().mockResolvedValue({ success: true });
        const updateOptions = vi.fn().mockResolvedValue({ success: true });
        (mockSession as any).rpc = {
            permissions: { paths: { add: addPath } },
            options: { update: updateOptions },
        };

        await runner.send({
            prompt: 'compare',
            workingDirectory: '/session-root',
            additionalDirectories: ['writable'],
            readOnlyDirectories: ['reference'],
            loadDefaultMcpConfig: false,
        });

        expect(addPath.mock.calls).toEqual([
            [{ path: path.resolve('/session-root', 'writable') }],
            [{ path: path.resolve('/session-root', 'reference') }],
        ]);
        expect(updateOptions).toHaveBeenCalledWith(expect.objectContaining({
            sandboxConfig: expect.objectContaining({
                userPolicy: {
                    filesystem: expect.objectContaining({
                        readonlyPaths: [path.resolve('/session-root', 'reference')],
                    }),
                },
            }),
        }));
    });

    it('searches every writable and read-only external root for custom instructions', async () => {
        const { runner, mockClient, mockSession } = makeRunner();
        (mockSession as any).rpc = {
            permissions: { paths: { add: vi.fn().mockResolvedValue({ success: true }) } },
            options: { update: vi.fn().mockResolvedValue({ success: true }) },
        };
        const root = path.resolve('/group');

        await runner.send({
            prompt: 'compare',
            workingDirectory: root,
            additionalDirectories: [path.resolve('/writable-a'), 'writable-b', path.resolve('/writable-a')],
            readOnlyDirectories: [path.resolve('/reference')],
            loadDefaultMcpConfig: false,
        });

        expect(mockClient.createSession).toHaveBeenCalledWith(expect.objectContaining({
            instructionDirectories: [
                path.resolve('/writable-a'),
                path.join(root, 'writable-b'),
                path.resolve('/reference'),
            ],
        }));
    });

    it('passes instruction directories when resuming a session', async () => {
        const { runner, mockClient, mockSession } = makeRunner();
        (mockSession as any).rpc = {
            permissions: { paths: { add: vi.fn().mockResolvedValue({ success: true }) } },
        };

        await runner.send({
            prompt: 'follow up',
            sessionId: 'existing-session',
            additionalDirectories: [path.resolve('/writable')],
            loadDefaultMcpConfig: false,
        });

        expect(mockClient.resumeSession).toHaveBeenCalledWith('existing-session', expect.objectContaining({
            instructionDirectories: [path.resolve('/writable')],
        }));
    });

    it('omits instruction directories when there are no external roots', async () => {
        const { runner, mockClient } = makeRunner();

        await runner.send({ prompt: 'hello', workingDirectory: path.resolve('/repo'), loadDefaultMcpConfig: false });

        expect(mockClient.createSession.mock.calls[0][0]).not.toHaveProperty('instructionDirectories');
    });

    it('rejects sandbox bypass requests before the caller permission handler', async () => {
        const approve = vi.fn().mockReturnValue({ kind: 'approve-once' });
        const { runner, mockClient, mockSession } = makeRunner();
        (mockSession as any).rpc = {
            permissions: { paths: { add: vi.fn().mockResolvedValue({ success: true }) } },
            options: { update: vi.fn().mockResolvedValue({ success: true }) },
        };
        const result = await runner.send({
            prompt: 'compare',
            readOnlyDirectories: ['/reference'],
            onPermissionRequest: approve,
            loadDefaultMcpConfig: false,
        });
        expect(result.success).toBe(true);
        const sessionConfig = mockClient.createSession.mock.calls[0][0];

        expect(sessionConfig.onPermissionRequest(
            { kind: 'shell', requestSandboxBypass: true },
            { sessionId: 'session-1' },
        )).toEqual({ kind: 'reject' });
        expect(approve).not.toHaveBeenCalled();
    });

    it('refuses file writes inside read-only roots even when the sandbox lets them through', async () => {
        const approve = vi.fn().mockReturnValue({ kind: 'approve-once' });
        const { runner, mockClient, mockSession } = makeRunner();
        (mockSession as any).rpc = {
            permissions: { paths: { add: vi.fn().mockResolvedValue({ success: true }) } },
            options: { update: vi.fn().mockResolvedValue({ success: true }) },
        };
        const work = path.resolve('/work');
        const reference = path.resolve('/work/reference');
        await runner.send({
            prompt: 'edit',
            workingDirectory: work,
            additionalDirectories: [path.resolve('/work/reference/out')],
            readOnlyDirectories: [reference],
            onPermissionRequest: approve,
            loadDefaultMcpConfig: false,
        });
        const { onPermissionRequest } = mockClient.createSession.mock.calls[0][0];
        const ask = (request: Record<string, unknown>) => onPermissionRequest(request, { sessionId: 'session-1' });

        // The edit tool creating a file under the read-only root (cwd is writable but less specific).
        expect(ask({ kind: 'write', fileName: path.join(reference, 'new.txt'), diff: '' })).toEqual({
            kind: 'reject',
            feedback: `${reference} is read-only in this chat; do not write there.`,
        });
        // A move whose target side is read-only, named only in fileEdits.
        expect(ask({
            kind: 'write',
            fileName: path.join(work, 'a.txt'),
            fileEdits: [{ before: { path: path.join(work, 'a.txt'), content: 'x' }, after: { path: path.join(reference, 'a.txt'), content: 'x' } }],
        })).toMatchObject({ kind: 'reject' });
        expect(approve).not.toHaveBeenCalled();

        // Writable folder inside the read-only root, the working directory, and non-write kinds go to the handler.
        expect(ask({ kind: 'write', fileName: path.join(reference, 'out', 'r.txt') })).toEqual({ kind: 'approve-once' });
        expect(ask({ kind: 'write', fileName: path.join(work, 'b.txt') })).toEqual({ kind: 'approve-once' });
        expect(ask({ kind: 'read', path: path.join(reference, 'x.txt') })).toEqual({ kind: 'approve-once' });
        expect(ask({ kind: 'shell', fullCommandText: 'ls' })).toEqual({ kind: 'approve-once' });
        expect(approve).toHaveBeenCalledTimes(4);
    });

    it('leaves write requests to the handler when there are no read-only roots', async () => {
        const approve = vi.fn().mockReturnValue({ kind: 'approve-once' });
        const { runner, mockClient } = makeRunner();
        await runner.send({ prompt: 'edit', workingDirectory: path.resolve('/work'), onPermissionRequest: approve, loadDefaultMcpConfig: false });
        const { onPermissionRequest } = mockClient.createSession.mock.calls[0][0];
        expect(onPermissionRequest({ kind: 'write', fileName: path.resolve('/elsewhere/x') }, { sessionId: 's' })).toEqual({ kind: 'approve-once' });
    });

    it('returns successful result with response text', async () => {
        const mockSession = createMockSession({ sendAndWaitResponse: { data: { content: 'hello' } } });
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            resumeSession: vi.fn(),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        const result = await runner.send({ prompt: 'hi', timeoutMs: 5000, loadDefaultMcpConfig: false });

        expect(result.success).toBe(true);
        expect(result.response).toBe('hello');
    });

    it('returns the requested model as the effective Copilot model', async () => {
        const mockSession = createMockSession({ sendAndWaitResponse: { data: { content: 'hello' } } });
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            resumeSession: vi.fn(),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        const result = await runner.send({ prompt: 'hi', model: 'claude-sonnet-4.6', timeoutMs: 5000, loadDefaultMcpConfig: false });

        expect(result.success).toBe(true);
        expect(result.effectiveModel).toBe('claude-sonnet-4.6');
    });

    it('invokes onSessionCreated with the session ID', async () => {
        const mockSession = createMockSession({ sessionId: 'my-session' });
        const mockClient = { createSession: vi.fn().mockResolvedValue(mockSession), stop: vi.fn().mockResolvedValue(undefined) };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        const receivedIds: string[] = [];
        await runner.send({
            prompt: 'test', timeoutMs: 5000, loadDefaultMcpConfig: false,
            onSessionCreated: (id) => receivedIds.push(id),
        });

        expect(receivedIds).toEqual(['my-session']);
    });

    it('returns failure when no response content', async () => {
        const mockSession = createMockSession({ sendAndWaitResponse: { data: {} } });
        const mockClient = { createSession: vi.fn().mockResolvedValue(mockSession), stop: vi.fn().mockResolvedValue(undefined) };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        const result = await runner.send({ prompt: 'test', timeoutMs: 5000, loadDefaultMcpConfig: false });

        expect(result.success).toBe(false);
        expect(result.error).toContain('No response received');
    });

    it('disconnects the active session when the abort signal fires', async () => {
        const controller = new AbortController();
        let rejectSend: ((error: Error) => void) | undefined;
        const mockSession = eventDrivenSession({
            sessionId: 'abort-session',
            sendAndWait: vi.fn().mockImplementation(() => new Promise((_resolve, reject) => {
                rejectSend = reject;
            })),
            abort: vi.fn().mockResolvedValue(undefined),
            disconnect: vi.fn().mockImplementation(() => {
                rejectSend?.(new Error('destroyed'));
                return Promise.resolve();
            }),
        });
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        const resultPromise = runner.send({
            prompt: 'test',
            timeoutMs: 5000,
            loadDefaultMcpConfig: false,
            signal: controller.signal,
        });
        await vi.waitFor(() => expect(mockSession.sendAndWait).toHaveBeenCalled(), { timeout: 1000 });
        controller.abort();

        const result = await resultPromise;
        expect(result.success).toBe(false);
        expect(result.error).toContain('destroyed');
        expect(mockSession.abort).toHaveBeenCalledTimes(1);
        expect(mockSession.disconnect).toHaveBeenCalled();
    });

    it.each([undefined, 'resumed-session'])('delivers WSL upload bytes on initial/resumed sends (%s)', async sessionId => {
        const { runner, mockSession, mockClient } = makeRunner();
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsl-image-'));
        const imagePath = path.join(tempDir, 'upload.png');
        const bytes = Buffer.from('image bytes');
        fs.writeFileSync(imagePath, bytes);
        try {
            mockSession.sendAndWait.mockImplementation(async ({ attachments }) => {
                expect(fs.readFileSync(attachments[0].path)).toEqual(bytes);
                return { data: { content: 'received' } };
            });
            const result = await runner.send({
                prompt: 'describe', sessionId, timeoutMs: 5000,
                workingDirectory: String.raw`\\wsl$\Ubuntu\home\tester\repo`,
                attachments: [{ type: 'file', path: imagePath, displayName: 'upload.png' }],
                loadDefaultMcpConfig: false,
            });
            expect(result.success).toBe(true);
            expect(mockSession.send).toHaveBeenCalledWith({
                prompt: 'describe', attachments: [{ type: 'file', path: imagePath, displayName: 'upload.png' }],
            });
            if (sessionId) expect(mockClient.resumeSession).toHaveBeenCalled();
            else expect(mockClient.createSession).toHaveBeenCalled();
            expect(fs.readFileSync(imagePath)).toEqual(bytes);
            expect(fs.readdirSync(tempDir)).toEqual(['upload.png']);
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it.each([undefined, 'resumed-session'])('delivers WSL images through streaming (%s)', async sessionId => {
        const { runner, mockSession } = makeRunner();
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsl-stream-image-'));
        const imagePath = path.join(dir, 'upload.png');
        fs.writeFileSync(imagePath, 'image bytes');
        const send = vi.spyOn(runner, 'sendWithStreaming').mockImplementation(async (...args) => {
            expect(fs.readFileSync(args[7]![0].path, 'utf8')).toBe('image bytes');
            return { response: 'received', turnCount: 1 };
        });
        Object.assign(mockSession, { on: vi.fn(), send: vi.fn() });
        try {
            const result = await runner.send({
                prompt: 'look', sessionId, streaming: true,
                workingDirectory: String.raw`\\wsl$\Ubuntu\repo`,
                attachments: [{ type: 'file', path: imagePath, displayName: 'upload.png' }],
                loadDefaultMcpConfig: false,
            });
            expect(result.success).toBe(true);
            expect(send).toHaveBeenCalledOnce();
            expect(fs.readFileSync(imagePath, 'utf8')).toBe('image bytes');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it.each(['error', 'cancel'])('retains WSL uploads and releases the client after %s', async outcome => {
        const { runner, mockClient, mockSession } = makeRunner();
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsl-failed-image-'));
        const imagePath = path.join(dir, 'upload.png');
        fs.writeFileSync(imagePath, 'image bytes');
        const controller = new AbortController();
        mockSession.sendAndWait.mockImplementation(async () => {
            if (outcome === 'error') throw new Error('provider rejected the image');
            controller.abort();
            return { data: { content: 'late answer' } };
        });
        try {
            const result = await runner.send({
                prompt: 'look', timeoutMs: 5000, signal: controller.signal,
                workingDirectory: String.raw`\\wsl$\Ubuntu\repo`,
                attachments: [{ type: 'file', path: imagePath, displayName: 'upload.png' }],
                loadDefaultMcpConfig: false,
            });
            expect(result.success).toBe(false);
            expect(result.error).toContain(outcome === 'error' ? 'provider rejected the image' : 'aborted');
            expect(mockClient.stop).toHaveBeenCalled();
            expect(mockSession.disconnect).toHaveBeenCalled();
            expect(fs.readFileSync(imagePath, 'utf8')).toBe('image bytes');
            expect(fs.readdirSync(dir)).toEqual(['upload.png']);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('fails before session creation if a WSL image is missing', async () => {
        const { runner, mockClient, mockSession } = makeRunner();
        const result = await runner.send({
            prompt: 'describe', workingDirectory: String.raw`\\wsl$\Ubuntu\repo`,
            attachments: [{ type: 'file', path: path.join(os.tmpdir(), 'missing-wsl-image.png'), displayName: 'missing.png' }],
        });
        expect(result.success).toBe(false);
        expect(result.error).toContain('Cannot read WSL image attachment');
        expect(mockClient.createSession).not.toHaveBeenCalled();
        expect(mockSession.sendAndWait).not.toHaveBeenCalled();
    });

    it('translates WSL attachment paths before sending', async () => {
        const mockSession = createMockSession({ sendAndWaitResponse: { data: { content: 'hello' } } });
        const mockClient = { createSession: vi.fn().mockResolvedValue(mockSession), stop: vi.fn().mockResolvedValue(undefined) };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });
        const workingDirectory = String.raw`\\wsl$\Ubuntu\home\tester\repo`;
        const attachmentPath = String.raw`\\wsl$\Ubuntu\home\tester\repo\README.md`;

        await runner.send({
            prompt: 'hi',
            workingDirectory,
            attachments: [{ type: 'file', path: attachmentPath, displayName: 'README.md' }],
            timeoutMs: 5000,
            loadDefaultMcpConfig: false,
        });

        expect(mockSession.send).toHaveBeenCalledWith({
            prompt: 'hi',
            attachments: [{ type: 'file', path: '/home/tester/repo/README.md', displayName: 'README.md' }],
        });
    });

    it('rejects WSL attachments outside the working directory', async () => {
        const mockSession = createMockSession({ sendAndWaitResponse: { data: { content: 'hello' } } });
        const mockClient = { createSession: vi.fn().mockResolvedValue(mockSession), stop: vi.fn().mockResolvedValue(undefined) };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });
        const workingDirectory = String.raw`\\wsl$\Ubuntu\home\tester\repo`;

        const result = await runner.send({
            prompt: 'hi',
            workingDirectory,
            attachments: [{ type: 'file', path: 'C:\\temp\\outside.txt', displayName: 'outside.txt' }],
            timeoutMs: 5000,
            loadDefaultMcpConfig: false,
        });

        expect(result.success).toBe(false);
        expect(result.error).toContain('only supports attachments inside the working directory');
    });
});

// ============================================================================
// send() — streaming path
// ============================================================================

describe('RequestRunner.send() — streaming path', () => {
    it('uses streaming when timeoutMs > 120000', async () => {
        const { session, dispatchEvent } = createStreamingMockSession();
        const mockClient = { createSession: vi.fn().mockResolvedValue(session), stop: vi.fn().mockResolvedValue(undefined) };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        const resultPromise = runner.send({
            prompt: 'stream test',
            timeoutMs: 200_000,
            loadDefaultMcpConfig: false,
        });

        await vi.waitFor(() => expect(session.on).toHaveBeenCalled(), { timeout: 1000 });
        dispatchEvent({ type: 'assistant.message', data: { content: 'streamed', messageId: 'msg-1' } });
        dispatchEvent({ type: 'session.idle', data: {} });

        const result = await resultPromise;
        expect(result.success).toBe(true);
        expect(result.response).toBe('streamed');
    });

    it('asks the session for token deltas when a chunk callback is given, and forwards them once', async () => {
        const { session, dispatchEvent } = createStreamingMockSession();
        const mockClient = { createSession: vi.fn().mockResolvedValue(session), stop: vi.fn().mockResolvedValue(undefined) };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        const chunks: string[] = [];
        const resultPromise = runner.send({
            prompt: 'stream test',
            loadDefaultMcpConfig: false,
            onStreamingChunk: chunk => chunks.push(chunk),
        });

        await vi.waitFor(() => expect(session.on).toHaveBeenCalled(), { timeout: 1000 });
        expect(mockClient.createSession.mock.calls[0][0]).toMatchObject({ streaming: true });
        dispatchEvent({ type: 'assistant.message_delta', data: { deltaContent: 'stre' } });
        dispatchEvent({ type: 'assistant.message_delta', data: { deltaContent: 'amed' } });
        dispatchEvent({ type: 'assistant.message', data: { content: 'streamed', messageId: 'msg-1' } });
        dispatchEvent({ type: 'session.idle', data: {} });

        const result = await resultPromise;
        expect(result.success).toBe(true);
        expect(chunks).toEqual(['stre', 'amed']);
    });

    it('leaves streaming off without a chunk callback', async () => {
        const { session, dispatchEvent } = createStreamingMockSession();
        const mockClient = { createSession: vi.fn().mockResolvedValue(session), stop: vi.fn().mockResolvedValue(undefined) };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        const resultPromise = runner.send({ prompt: 'stream test', timeoutMs: 200_000, loadDefaultMcpConfig: false });
        await vi.waitFor(() => expect(session.on).toHaveBeenCalled(), { timeout: 1000 });
        expect(mockClient.createSession.mock.calls[0][0]).not.toHaveProperty('streaming');
        dispatchEvent({ type: 'assistant.message', data: { content: 'done' } });
        dispatchEvent({ type: 'session.idle', data: {} });
        await resultPromise;
    });

    it('surfaces the captured user.message event id on the result (rewind anchor — AC-01)', async () => {
        const { session, dispatchEvent } = createStreamingMockSession();
        const mockClient = { createSession: vi.fn().mockResolvedValue(session), stop: vi.fn().mockResolvedValue(undefined) };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        const resultPromise = runner.send({
            prompt: 'stream test',
            timeoutMs: 200_000,
            loadDefaultMcpConfig: false,
        });

        await vi.waitFor(() => expect(session.on).toHaveBeenCalled(), { timeout: 1000 });
        dispatchEvent({ type: 'user.message', id: 'evt-user-42', data: { content: 'stream test' } });
        dispatchEvent({ type: 'assistant.message', data: { content: 'streamed' } });
        dispatchEvent({ type: 'session.idle', data: {} });

        const result = await resultPromise;
        expect(result.success).toBe(true);
        expect(result.userMessageEventId).toBe('evt-user-42');
    });
});

describe('RequestRunner.send() — steering the running turn', () => {
    it('steers through SessionManager only while the turn runs, and answers it in the same turn', async () => {
        const { session, dispatchEvent } = createStreamingMockSession('steer-session');
        const mockClient = { createSession: vi.fn().mockResolvedValue(session), stop: vi.fn().mockResolvedValue(undefined) };
        const { runner, sessionManager } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        await expect(sessionManager.steer('steer-session', 'too early')).resolves.toBe(false);
        const resultPromise = runner.send({ prompt: 'first', timeoutMs: 200_000, loadDefaultMcpConfig: false });
        await vi.waitFor(() => expect(session.on).toHaveBeenCalled(), { timeout: 1000 });

        dispatchEvent({ type: 'user.message', id: 'u1' });
        dispatchEvent({ type: 'assistant.message', data: { content: 'part one' } });
        await expect(sessionManager.steer('steer-session', 'steered')).resolves.toBe(true);
        expect(session.send).toHaveBeenLastCalledWith({ prompt: 'steered', mode: 'immediate' });
        // Idle before the steered message shows up must not end the turn.
        dispatchEvent({ type: 'session.idle', data: {} });
        dispatchEvent({ type: 'user.message', id: 'u2' });
        dispatchEvent({ type: 'assistant.message', data: { content: 'steered reply' } });
        dispatchEvent({ type: 'session.idle', data: {} });

        const result = await resultPromise;
        expect(result.response).toBe('part one\n\nsteered reply');
        await expect(sessionManager.steer('steer-session', 'after')).resolves.toBe(false);
    });
});

// ============================================================================
// send() — error handling
// ============================================================================

describe('RequestRunner.send() — error handling', () => {
    it('wraps unexpected errors as failure result', async () => {
        const { runner } = makeRunner({
            createClient: vi.fn().mockRejectedValue(new Error('spawn failed')),
        });

        const result = await runner.send({ prompt: 'test', loadDefaultMcpConfig: false });

        expect(result.success).toBe(false);
        expect(result.error).toContain('spawn failed');
    });

    it('does not create a fallback session when strict session resume fails', async () => {
        const mockClient = {
            createSession: vi.fn(),
            resumeSession: vi.fn().mockRejectedValue(new Error('Session expired')),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });
        const onSessionCreated = vi.fn();

        const result = await runner.send({
            prompt: 'continue',
            sessionId: 'expired-session',
            strictSessionResume: true,
            timeoutMs: 5000,
            loadDefaultMcpConfig: false,
            onSessionCreated,
        });

        expect(result.success).toBe(false);
        expect(result.error).toContain('Session expired');
        expect(result.sessionId).toBe('expired-session');
        expect(mockClient.resumeSession).toHaveBeenCalledTimes(1);
        expect(mockClient.createSession).not.toHaveBeenCalled();
        expect(onSessionCreated).not.toHaveBeenCalled();
    });
});

// ============================================================================
// send() — onUserInputRequest threading
// ============================================================================

describe('RequestRunner.send() — onUserInputRequest', () => {
    it('threads onUserInputRequest into session config when provided', async () => {
        const mockSession = createMockSession({ sendAndWaitResponse: { data: { content: 'ok' } } });
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        const handler = vi.fn().mockResolvedValue({ answer: 'yes', wasFreeform: false });
        await runner.send({
            prompt: 'test',
            timeoutMs: 5000,
            loadDefaultMcpConfig: false,
            onUserInputRequest: handler,
        });

        const sessionConfig = mockClient.createSession.mock.calls[0][0];
        expect(sessionConfig.onUserInputRequest).toBe(handler);
    });

    it('omits onUserInputRequest from session config when not provided', async () => {
        const mockSession = createMockSession({ sendAndWaitResponse: { data: { content: 'ok' } } });
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        await runner.send({
            prompt: 'test',
            timeoutMs: 5000,
            loadDefaultMcpConfig: false,
        });

        const sessionConfig = mockClient.createSession.mock.calls[0][0];
        expect(sessionConfig.onUserInputRequest).toBeUndefined();
    });
});

// ============================================================================
// send() — infiniteSessions threading
// ============================================================================

describe('RequestRunner.send() — infiniteSessions', () => {
    it('threads infiniteSessions into session config when provided', async () => {
        const mockSession = createMockSession({ sendAndWaitResponse: { data: { content: 'ok' } } });
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        await runner.send({
            prompt: 'test',
            timeoutMs: 5000,
            loadDefaultMcpConfig: false,
            infiniteSessions: { enabled: true },
        });

        const sessionConfig = mockClient.createSession.mock.calls[0][0];
        expect(sessionConfig.infiniteSessions).toEqual({ enabled: true });
    });

    it('forwards custom thresholds to session config', async () => {
        const mockSession = createMockSession({ sendAndWaitResponse: { data: { content: 'ok' } } });
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        await runner.send({
            prompt: 'test',
            timeoutMs: 5000,
            loadDefaultMcpConfig: false,
            infiniteSessions: { enabled: true, backgroundCompactionThreshold: 0.7, bufferExhaustionThreshold: 0.9 },
        });

        const sessionConfig = mockClient.createSession.mock.calls[0][0];
        expect(sessionConfig.infiniteSessions).toEqual({
            enabled: true,
            backgroundCompactionThreshold: 0.7,
            bufferExhaustionThreshold: 0.9,
        });
    });

    it('omits infiniteSessions from session config when not provided', async () => {
        const mockSession = createMockSession({ sendAndWaitResponse: { data: { content: 'ok' } } });
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        await runner.send({
            prompt: 'test',
            timeoutMs: 5000,
            loadDefaultMcpConfig: false,
        });

        const sessionConfig = mockClient.createSession.mock.calls[0][0];
        expect(sessionConfig.infiniteSessions).toBeUndefined();
    });
});

// ============================================================================
// send() — MCP config loading
// ============================================================================

describe('RequestRunner.send() — MCP config loading', () => {
    it('loads effective MCP config using the request working directory', async () => {
        const mockSession = createMockSession({ sendAndWaitResponse: { data: { content: 'ok' } } });
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        vi.mocked(loadEffectiveMcpConfig).mockReturnValue({
            success: true,
            fileExists: true,
            configPath: 'workspace-config',
            mcpServers: {
                workspace: {
                    type: 'local',
                    command: 'workspace-server',
                    tools: ['*'],
                },
            },
        });
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        await runner.send({
            prompt: 'test',
            workingDirectory: 'workspace-dir',
            timeoutMs: 5000,
        });

        expect(loadEffectiveMcpConfig).toHaveBeenCalledWith({
            workingDirectory: 'workspace-dir',
            explicitMcpServers: undefined,
            loadDefaultMcpConfig: undefined,
        });
        const sessionConfig = mockClient.createSession.mock.calls[0][0];
        expect(sessionConfig.mcpServers).toEqual({
            workspace: {
                type: 'local',
                command: 'workspace-server',
                tools: ['*'],
            },
        });
    });

    it('does not load workspace MCP config when default MCP loading is disabled', async () => {
        const mockSession = createMockSession({ sendAndWaitResponse: { data: { content: 'ok' } } });
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        await runner.send({
            prompt: 'test',
            workingDirectory: 'workspace-dir',
            timeoutMs: 5000,
            loadDefaultMcpConfig: false,
        });

        expect(loadEffectiveMcpConfig).not.toHaveBeenCalled();
        const sessionConfig = mockClient.createSession.mock.calls[0][0];
        expect(sessionConfig.mcpServers).toBeUndefined();
    });

    it('passes an explicit empty MCP config through to disable all MCP servers', async () => {
        const mockSession = createMockSession({ sendAndWaitResponse: { data: { content: 'ok' } } });
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        vi.mocked(loadEffectiveMcpConfig).mockReturnValue({
            success: true,
            fileExists: true,
            configPath: 'workspace-config',
            mcpServers: {},
        });
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        await runner.send({
            prompt: 'test',
            workingDirectory: 'workspace-dir',
            timeoutMs: 5000,
            mcpServers: {},
        });

        const sessionConfig = mockClient.createSession.mock.calls[0][0];
        expect(sessionConfig.mcpServers).toEqual({});
    });
});

// ============================================================================
// transform()
// ============================================================================

describe('RequestRunner.transform()', () => {
    it('returns a structured success result with response text and metadata', async () => {
        const { runner } = makeRunner();
        const sendSpy = vi.spyOn(runner, 'send').mockResolvedValue({ success: true, response: 'raw result', effectiveModel: 'gpt-5.4-mini' });

        const result = await runner.transform('prompt');
        expect(result.success).toBe(true);
        expect(result.text).toBe('raw result');
        expect(result.effectiveModel).toBe('gpt-5.4-mini');
        sendSpy.mockRestore();
    });

    it('owns no model default — passes the caller model through', async () => {
        const { runner } = makeRunner();
        const sendSpy = vi.spyOn(runner, 'send').mockResolvedValue({ success: true, response: 'ok' });

        await runner.transform('prompt', { model: 'gpt-5.4-mini' });
        expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ model: 'gpt-5.4-mini' }));
    });

    it('does not inject a model when none is supplied', async () => {
        const { runner } = makeRunner();
        const sendSpy = vi.spyOn(runner, 'send').mockResolvedValue({ success: true, response: 'ok' });

        await runner.transform('prompt');
        expect(sendSpy.mock.calls[0][0].model).toBeUndefined();
    });

    it('defaults to no MCP and denied permissions', async () => {
        const { runner } = makeRunner();
        const sendSpy = vi.spyOn(runner, 'send').mockResolvedValue({ success: true, response: 'ok' });

        await runner.transform('prompt');
        const opts = sendSpy.mock.calls[0][0];
        expect(opts.loadDefaultMcpConfig).toBe(false);
        expect(opts.onPermissionRequest).toBe(denyAllPermissions);
    });

    it('allows overriding MCP and permission defaults', async () => {
        const { runner } = makeRunner();
        const handler = vi.fn();
        const sendSpy = vi.spyOn(runner, 'send').mockResolvedValue({ success: true, response: 'ok' });

        await runner.transform('prompt', { loadDefaultMcpConfig: true, onPermissionRequest: handler as never });
        const opts = sendSpy.mock.calls[0][0];
        expect(opts.loadDefaultMcpConfig).toBe(true);
        expect(opts.onPermissionRequest).toBe(handler);
    });

    it('uses custom sendFn when provided (allows spy on service.sendMessage)', async () => {
        const { runner } = makeRunner();
        const customSend = vi.fn().mockResolvedValue({ success: true, response: 'custom' });

        const result = await runner.transform('prompt', undefined, customSend);
        expect(result.text).toBe('custom');
        expect(customSend).toHaveBeenCalled();
    });

    it('returns a failure result (does not throw) when sendMessage fails', async () => {
        const { runner } = makeRunner();
        vi.spyOn(runner, 'send').mockResolvedValue({ success: false, error: 'AI error' });

        const result = await runner.transform('prompt');
        expect(result.success).toBe(false);
        expect(result.text).toBe('');
        expect(result.error).toBe('AI error');
    });

    it('returns a failure result when send throws', async () => {
        const { runner } = makeRunner();
        vi.spyOn(runner, 'send').mockRejectedValue(new Error('Network failure'));

        const result = await runner.transform('prompt');
        expect(result.success).toBe(false);
        expect(result.error).toBe('Network failure');
    });

    it('returns empty text when response is undefined', async () => {
        const { runner } = makeRunner();
        vi.spyOn(runner, 'send').mockResolvedValue({ success: true, response: undefined });

        const result = await runner.transform('prompt');
        expect(result.success).toBe(true);
        expect(result.text).toBe('');
    });

    it('maps options.cwd to workingDirectory on send', async () => {
        const { runner } = makeRunner();
        const sendSpy = vi.spyOn(runner, 'send').mockResolvedValue({ success: true, response: 'ok' });

        await runner.transform('prompt', { cwd: '/my/project' });
        expect(sendSpy).toHaveBeenCalledWith(
            expect.objectContaining({ workingDirectory: '/my/project' }),
        );
    });
});

// ============================================================================
// send() — external client (keepalive)
// ============================================================================

describe('RequestRunner.send() — external client (keepalive)', () => {
    it('uses provided client instead of creating a new one', async () => {
        const mockSession = createMockSession({ sendAndWaitResponse: { data: { content: 'hello' } } });
        const externalClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            resumeSession: vi.fn(),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const createClient = vi.fn();
        const { runner } = makeRunner({ createClient });

        const result = await runner.send({
            prompt: 'test',
            client: externalClient as any,
            timeoutMs: 5000,
            loadDefaultMcpConfig: false,
        });

        expect(result.success).toBe(true);
        expect(result.response).toBe('hello');
        expect(createClient).not.toHaveBeenCalled();
    });

    it('does NOT call client.stop() when client is externally provided', async () => {
        const mockSession = createMockSession({ sendAndWaitResponse: { data: { content: 'hello' } } });
        const externalClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner();

        await runner.send({
            prompt: 'test',
            client: externalClient as any,
            timeoutMs: 5000,
            loadDefaultMcpConfig: false,
        });

        expect(externalClient.stop).not.toHaveBeenCalled();
    });

    it('still calls session.disconnect() even when client is externally provided', async () => {
        const mockSession = createMockSession({ sendAndWaitResponse: { data: { content: 'hello' } } });
        const externalClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner();

        await runner.send({
            prompt: 'test',
            client: externalClient as any,
            timeoutMs: 5000,
            loadDefaultMcpConfig: false,
        });

        expect(mockSession.disconnect).toHaveBeenCalled();
    });

    it('DOES call client.stop() when client is internally created', async () => {
        const mockSession = createMockSession({ sendAndWaitResponse: { data: { content: 'hello' } } });
        const internalClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(internalClient) });

        await runner.send({ prompt: 'test', timeoutMs: 5000, loadDefaultMcpConfig: false });

        expect(internalClient.stop).toHaveBeenCalled();
    });

    it('does not stop external client on error', async () => {
        const externalClient = {
            createSession: vi.fn().mockRejectedValue(new Error('session failed')),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner();

        const result = await runner.send({
            prompt: 'test',
            client: externalClient as any,
            timeoutMs: 5000,
            loadDefaultMcpConfig: false,
        });

        expect(result.success).toBe(false);
        expect(externalClient.stop).not.toHaveBeenCalled();
    });
});

// ============================================================================
// Proactive MCP OAuth probe
// ============================================================================

describe('RequestRunner.send() — proactive MCP OAuth probe', () => {
    it('calls onMcpOAuthRequired when proactive login returns authorizationUrl', async () => {
        const loginFn = vi.fn().mockResolvedValue({ authorizationUrl: 'https://auth.example.com/authorize' });
        const mockSession = {
            ...createMockSession({ sessionId: 'probe-session' }),
            on: vi.fn().mockReturnValue(() => {}),
            rpc: { mcp: { oauth: { login: loginFn } } },
        };
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        const oauthEvents: any[] = [];
        vi.mocked(loadEffectiveMcpConfig).mockReturnValue({
            success: true,
            fileExists: true,
            mcpServers: { 'remote-server': { type: 'http', url: 'https://mcp.example.com' } },
            configPath: '/fake/mcp.json',
        });

        await runner.send({
            prompt: 'test',
            timeoutMs: 5000,
            loadDefaultMcpConfig: true,
            onMcpOAuthRequired: (event) => oauthEvents.push(event),
        });

        // Give the fire-and-forget promise time to resolve
        await new Promise(r => setTimeout(r, 50));

        expect(loginFn).toHaveBeenCalledWith({ serverName: 'remote-server' });
        expect(oauthEvents).toHaveLength(1);
        expect(oauthEvents[0]).toMatchObject({
            serverName: 'remote-server',
            serverUrl: 'https://mcp.example.com',
            authorizationUrl: 'https://auth.example.com/authorize',
            sessionId: 'probe-session',
        });
        expect(oauthEvents[0].requestId).toMatch(/^proactive-remote-server-/);
    });

    it('does not call onMcpOAuthRequired when login returns no authorizationUrl', async () => {
        const loginFn = vi.fn().mockResolvedValue({});
        const mockSession = {
            ...createMockSession({ sessionId: 'no-auth-session' }),
            on: vi.fn().mockReturnValue(() => {}),
            rpc: { mcp: { oauth: { login: loginFn } } },
        };
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        const oauthEvents: any[] = [];
        vi.mocked(loadEffectiveMcpConfig).mockReturnValue({
            success: true,
            fileExists: true,
            mcpServers: { 'remote-server': { type: 'sse', url: 'https://mcp.example.com/sse' } },
            configPath: '/fake/mcp.json',
        });

        await runner.send({
            prompt: 'test',
            timeoutMs: 5000,
            loadDefaultMcpConfig: true,
            onMcpOAuthRequired: (event) => oauthEvents.push(event),
        });

        await new Promise(r => setTimeout(r, 50));

        expect(loginFn).toHaveBeenCalledWith({ serverName: 'remote-server' });
        expect(oauthEvents).toHaveLength(0);
    });

    it('does not probe local (stdio) servers', async () => {
        const loginFn = vi.fn().mockResolvedValue({ authorizationUrl: 'https://auth.example.com' });
        const mockSession = {
            ...createMockSession({ sessionId: 'local-session' }),
            on: vi.fn().mockReturnValue(() => {}),
            rpc: { mcp: { oauth: { login: loginFn } } },
        };
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        vi.mocked(loadEffectiveMcpConfig).mockReturnValue({
            success: true,
            fileExists: true,
            mcpServers: { 'local-tool': { command: 'node', args: ['server.js'] } },
            configPath: '/fake/mcp.json',
        });

        await runner.send({
            prompt: 'test',
            timeoutMs: 5000,
            loadDefaultMcpConfig: true,
            onMcpOAuthRequired: () => {},
        });

        await new Promise(r => setTimeout(r, 50));

        expect(loginFn).not.toHaveBeenCalled();
    });

    it('handles login probe errors gracefully without blocking', async () => {
        const loginFn = vi.fn().mockRejectedValue(new Error('probe network error'));
        const mockSession = {
            ...createMockSession({ sessionId: 'error-session' }),
            rpc: { mcp: { oauth: { login: loginFn } } },
        };
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        vi.mocked(loadEffectiveMcpConfig).mockReturnValue({
            success: true,
            fileExists: true,
            mcpServers: { 'failing-server': { type: 'http', url: 'https://down.example.com' } },
            configPath: '/fake/mcp.json',
        });

        // Should not throw despite probe failure
        const result = await runner.send({
            prompt: 'test',
            timeoutMs: 5000,
            loadDefaultMcpConfig: true,
            onMcpOAuthRequired: () => {},
        });

        await new Promise(r => setTimeout(r, 50));

        expect(result.success).toBe(true);
        expect(loginFn).toHaveBeenCalledWith({ serverName: 'failing-server' });
    });
});

// ============================================================================
// send() — contextTier
// ============================================================================

describe('RequestRunner.send() — contextTier', () => {
    it('passes contextTier to createSession', async () => {
        const mockSession = createMockSession();
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            resumeSession: vi.fn(),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        await runner.send({ prompt: 'hi', model: 'gpt-5', contextTier: 'long_context', timeoutMs: 5000, loadDefaultMcpConfig: false });

        const sessionConfig = mockClient.createSession.mock.calls[0][0];
        expect(sessionConfig.contextTier).toBe('long_context');
        expect(sessionConfig.model).toBe('gpt-5');
    });

    it('omits contextTier from session config when undefined', async () => {
        const mockSession = createMockSession();
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            resumeSession: vi.fn(),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        await runner.send({ prompt: 'hi', model: 'gpt-5', timeoutMs: 5000, loadDefaultMcpConfig: false });

        const sessionConfig = mockClient.createSession.mock.calls[0][0];
        expect(sessionConfig).not.toHaveProperty('contextTier');
    });

    it('passes contextTier to resumeSession', async () => {
        const mockSession = createMockSession({ sessionId: 'resumed-session' });
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            resumeSession: vi.fn().mockResolvedValue(mockSession),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        await runner.send({ prompt: 'hi', model: 'gpt-5', contextTier: 'long_context', sessionId: 'resumed-session', timeoutMs: 5000, loadDefaultMcpConfig: false });

        expect(mockClient.resumeSession).toHaveBeenCalledOnce();
        const sessionConfig = mockClient.resumeSession.mock.calls[0][1];
        expect(sessionConfig.contextTier).toBe('long_context');
    });

    it('passes contextTier to session.setModel in the delayed model-switch path', async () => {
        const mockSession = createMockSession();
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            resumeSession: vi.fn(),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        // model + reasoningEffort triggers the delayed setModel path
        await runner.send({ prompt: 'hi', model: 'gpt-5', reasoningEffort: 'high', contextTier: 'long_context', timeoutMs: 5000, loadDefaultMcpConfig: false });

        // Session config carries neither the model nor the tier — both follow the model switch
        const sessionConfig = mockClient.createSession.mock.calls[0][0];
        expect(sessionConfig).not.toHaveProperty('model');
        expect(sessionConfig).not.toHaveProperty('contextTier');

        expect(mockSession.setModel).toHaveBeenCalledWith('gpt-5', { reasoningEffort: 'high', contextTier: 'long_context' });
    });

    it('omits contextTier from setModel options when undefined in the delayed model-switch path', async () => {
        const mockSession = createMockSession();
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            resumeSession: vi.fn(),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        await runner.send({ prompt: 'hi', model: 'gpt-5', reasoningEffort: 'high', timeoutMs: 5000, loadDefaultMcpConfig: false });

        expect(mockSession.setModel).toHaveBeenCalledWith('gpt-5', { reasoningEffort: 'high' });
    });

    it('preserves both reasoningEffort and contextTier in session config when no model is set', async () => {
        const mockSession = createMockSession();
        const mockClient = {
            createSession: vi.fn().mockResolvedValue(mockSession),
            resumeSession: vi.fn(),
            stop: vi.fn().mockResolvedValue(undefined),
        };
        const { runner } = makeRunner({ createClient: vi.fn().mockResolvedValue(mockClient) });

        // Without a model there is no delayed switch — both fields go to createSession
        await runner.send({ prompt: 'hi', reasoningEffort: 'high', contextTier: 'long_context', timeoutMs: 5000, loadDefaultMcpConfig: false });

        const sessionConfig = mockClient.createSession.mock.calls[0][0];
        expect(sessionConfig.reasoningEffort).toBe('high');
        expect(sessionConfig.contextTier).toBe('long_context');
        expect(mockSession.setModel).not.toHaveBeenCalled();
    });
});

// ============================================================================
// send() — unavailable CLI default model
// ============================================================================

describe('RequestRunner.send() — unavailable default model', () => {
    const unavailable = new Error('Execution failed: Model "old-model" is not available.');

    it.each([undefined, 'existing-session'])('runs the turn on Auto when no model was chosen (session %s)', async sessionId => {
        const { runner, mockSession } = makeRunner();
        mockSession.sendAndWait.mockRejectedValueOnce(unavailable).mockResolvedValueOnce({ data: { content: 'reply' } });

        const result = await runner.send({ prompt: 'test', sessionId, loadDefaultMcpConfig: false });

        expect(result).toMatchObject({ success: true, response: 'reply', effectiveModel: 'auto' });
        expect(mockSession.setModel).toHaveBeenCalledExactlyOnceWith('auto');
        expect(mockSession.sendAndWait).toHaveBeenCalledTimes(2);
    });

    it.each([
        ['a chosen model is unavailable', { model: 'old-model' }, unavailable],
        ['the turn fails for another reason', {}, new Error('rate limited')],
    ])('keeps the error when %s', async (_name, options, error) => {
        const { runner, mockSession } = makeRunner();
        mockSession.sendAndWait.mockRejectedValue(error);

        const result = await runner.send({ prompt: 'test', loadDefaultMcpConfig: false, ...options });

        expect(result.success).toBe(false);
        expect(result.error).toContain(error.message);
        expect(mockSession.setModel).not.toHaveBeenCalled();
        expect(mockSession.sendAndWait).toHaveBeenCalledTimes(1);
    });

    it('starts later turns without a chosen model on Auto once the default failed', async () => {
        const { runner, mockSession } = makeRunner();
        mockSession.sendAndWait
            .mockRejectedValueOnce(unavailable)
            .mockResolvedValueOnce({ data: { content: 'first' } })
            .mockResolvedValueOnce({ data: { content: 'second' } })
            .mockResolvedValueOnce({ data: { content: 'chosen' } });

        await runner.send({ prompt: 'one', loadDefaultMcpConfig: false });
        const second = await runner.send({ prompt: 'two', loadDefaultMcpConfig: false });
        const chosen = await runner.send({ prompt: 'three', model: 'gpt-x', loadDefaultMcpConfig: false });

        expect(second).toMatchObject({ success: true, response: 'second', effectiveModel: 'auto' });
        expect(chosen).toMatchObject({ success: true, response: 'chosen' });
        expect(mockSession.setModel.mock.calls.map(call => call[0])).toEqual(['auto', 'auto']);
        expect(mockSession.sendAndWait).toHaveBeenCalledTimes(4);
    });

    it('runs a turn on a repo default model the account lost on Auto, and later turns start there', async () => {
        const { runner, mockSession } = makeRunner();
        mockSession.sendAndWait
            .mockRejectedValueOnce(unavailable)
            .mockResolvedValueOnce({ data: { content: 'first' } })
            .mockResolvedValueOnce({ data: { content: 'second' } })
            .mockRejectedValueOnce(unavailable);

        const first = await runner.send({ prompt: 'one', model: 'old-model', modelIsDefault: true, loadDefaultMcpConfig: false });
        const second = await runner.send({ prompt: 'two', model: 'old-model', modelIsDefault: true, loadDefaultMcpConfig: false });
        // The same model picked for a chat still fails.
        const picked = await runner.send({ prompt: 'three', model: 'old-model', loadDefaultMcpConfig: false });

        expect(first).toMatchObject({ success: true, response: 'first', effectiveModel: 'auto' });
        expect(second).toMatchObject({ success: true, response: 'second', effectiveModel: 'auto' });
        expect(picked).toMatchObject({ success: false, error: expect.stringContaining('"old-model" is not available') });
        expect(mockSession.setModel.mock.calls.map(call => call[0])).toEqual(['auto', 'auto']);
        expect(mockSession.sendAndWait).toHaveBeenCalledTimes(4);
    });

    it('reports the second failure when Auto fails too', async () => {
        const { runner, mockSession } = makeRunner();
        mockSession.sendAndWait.mockRejectedValueOnce(unavailable).mockRejectedValueOnce(new Error('Model "auto" is not available.'));

        const result = await runner.send({ prompt: 'test', loadDefaultMcpConfig: false });

        expect(result).toMatchObject({ success: false, error: expect.stringContaining('"auto"') });
        expect(mockSession.sendAndWait).toHaveBeenCalledTimes(2);
    });
});
