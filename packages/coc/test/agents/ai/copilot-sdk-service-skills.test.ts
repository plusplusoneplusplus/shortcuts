/**
 * Verifies that `skillDirectories` and `disabledSkills` from SendMessageOptions
 * are correctly forwarded to the underlying SDK session creation.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CopilotSDKService, resetCopilotSDKService } from '../../../src/agents/copilot-sdk-service';
import {
    createStreamingMockSession,
    createMockSDKModule,
} from '../helpers/mock-sdk';

// Suppress logger output during tests


// Mock trusted-folder and mcp-config-loader to avoid filesystem access
vi.mock('../../../src/agents/trusted-folder', () => ({
    ensureFolderTrusted: vi.fn(),
}));

vi.mock('../../../src/agents/mcp-config-loader', () => ({
    loadDefaultMcpConfig: vi.fn().mockReturnValue({
        success: false,
        fileExists: false,
        mcpServers: {},
    }),
    loadEffectiveMcpConfig: vi.fn().mockReturnValue({
        success: true,
        fileExists: false,
        configPath: '',
        mcpServers: {},
    }),
    mergeMcpConfigs: vi.fn().mockImplementation(
        (base: Record<string, any>, override?: Record<string, any>) => ({
            ...base,
            ...override,
        }),
    ),
}));

vi.mock('../../../src/agents/cli-stored-token', () => ({ resolveCliStoredToken: vi.fn().mockResolvedValue(undefined) }));
const createSdkClientMock = vi.fn();
vi.mock('../../../src/agents/sdk-client-factory', () => ({
    createSdkClient: (...args: any[]) => createSdkClientMock(...args),
}));

describe('CopilotSDKService - Skills Passthrough', () => {
    let service: CopilotSDKService;

    beforeEach(() => {
        resetCopilotSDKService();
        service = CopilotSDKService.getInstance();
        vi.clearAllMocks();
    });

    afterEach(async () => {
        service.dispose();
        resetCopilotSDKService();
    });

    // ========================================================================
    // sendMessage — skillDirectories
    // ========================================================================

    it('should forward skillDirectories to createSession', async () => {
        const mockSession = {
            sessionId: 'skills-dir-test',
            sendAndWait: vi.fn().mockResolvedValue({ data: { content: 'response' } }),
            disconnect: vi.fn().mockResolvedValue(undefined),
        };

        const { MockCopilotClient, mockClient } = createMockSDKModule(mockSession);
        const serviceAny = service as any;
        createSdkClientMock.mockImplementation((opts: any) => new MockCopilotClient(opts));
        serviceAny.availabilityCache = { available: true, sdkPath: '/fake/sdk' };

        await service.sendMessage({
            prompt: 'Use skills',
            workingDirectory: '/test',
            timeoutMs: 60000,
            loadDefaultMcpConfig: false,
            skillDirectories: ['/workspace/.github/skills'],
        });

        expect(mockClient.createSession).toHaveBeenCalledTimes(1);
        const sessionOpts = mockClient.createSession.mock.calls[0][0];
        expect(sessionOpts.skillDirectories).toEqual(['/workspace/.github/skills']);
    });

    it('starts the Copilot client with the chat environment variables', async () => {
        const mockSession = {
            sessionId: 'env-test',
            sendAndWait: vi.fn().mockResolvedValue({ data: { content: 'response' } }),
            disconnect: vi.fn().mockResolvedValue(undefined),
        };
        const { MockCopilotClient } = createMockSDKModule(mockSession);
        createSdkClientMock.mockImplementation((opts: any) => new MockCopilotClient(opts));
        (service as any).availabilityCache = { available: true, sdkPath: '/fake/sdk' };

        await service.sendMessage({ prompt: 'hi', workingDirectory: '/test', timeoutMs: 60000, environmentVariables: { COC_TEST_STAGE: 'ci' } });

        const clientOpts = createSdkClientMock.mock.calls.at(-1)![0];
        expect(clientOpts.env).toEqual({ COC_TEST_STAGE: 'ci' });
    });

    // ========================================================================
    // sendMessage — pluginDirectories
    // ========================================================================

    it('mounts host plugin folders and drops natively installed plugins', async () => {
        const update = vi.fn().mockResolvedValue({ success: true });
        const mockSession = {
            sessionId: 'plugins-test',
            sendAndWait: vi.fn().mockResolvedValue({ data: { content: 'response' } }),
            disconnect: vi.fn().mockResolvedValue(undefined),
            rpc: { options: { update } },
        };

        const { MockCopilotClient, mockClient } = createMockSDKModule(mockSession);
        createSdkClientMock.mockImplementation((opts: any) => new MockCopilotClient(opts));
        (service as any).availabilityCache = { available: true, sdkPath: '/fake/sdk' };

        await service.sendMessage({
            prompt: 'Use plugins',
            workingDirectory: '/test',
            timeoutMs: 60000,
            loadDefaultMcpConfig: false,
            pluginDirectories: ['/plugins/a'],
        });

        expect(mockClient.createSession.mock.calls[0][0].pluginDirectories).toEqual(['/plugins/a']);
        expect(update).toHaveBeenCalledWith({ installedPlugins: [] });
    });

    it('leaves Copilot plugins alone when pluginDirectories is omitted', async () => {
        const update = vi.fn().mockResolvedValue({ success: true });
        const mockSession = {
            sessionId: 'no-plugins-test',
            sendAndWait: vi.fn().mockResolvedValue({ data: { content: 'response' } }),
            disconnect: vi.fn().mockResolvedValue(undefined),
            rpc: { options: { update } },
        };

        const { MockCopilotClient, mockClient } = createMockSDKModule(mockSession);
        createSdkClientMock.mockImplementation((opts: any) => new MockCopilotClient(opts));
        (service as any).availabilityCache = { available: true, sdkPath: '/fake/sdk' };

        await service.sendMessage({ prompt: 'No plugins', workingDirectory: '/test', timeoutMs: 60000, loadDefaultMcpConfig: false });

        expect(mockClient.createSession.mock.calls[0][0]).not.toHaveProperty('pluginDirectories');
        expect(update).not.toHaveBeenCalled();
    });

    it('fails the turn when native plugins cannot be turned off', async () => {
        const mockSession = {
            sessionId: 'plugins-reject-test',
            sendAndWait: vi.fn().mockResolvedValue({ data: { content: 'response' } }),
            disconnect: vi.fn().mockResolvedValue(undefined),
            rpc: { options: { update: vi.fn().mockResolvedValue({ success: false }) } },
        };

        const { MockCopilotClient } = createMockSDKModule(mockSession);
        createSdkClientMock.mockImplementation((opts: any) => new MockCopilotClient(opts));
        (service as any).availabilityCache = { available: true, sdkPath: '/fake/sdk' };

        const result = await service.sendMessage({
            prompt: 'Use plugins',
            workingDirectory: '/test',
            timeoutMs: 60000,
            loadDefaultMcpConfig: false,
            pluginDirectories: [],
        });

        expect(result.success).toBe(false);
        expect(result.error).toContain('natively installed Copilot plugins');
        expect(mockSession.sendAndWait).not.toHaveBeenCalled();
    });

    // ========================================================================
    // sendMessage — disabledSkills
    // ========================================================================

    it('should forward disabledSkills to createSession', async () => {
        const mockSession = {
            sessionId: 'disabled-skills-test',
            sendAndWait: vi.fn().mockResolvedValue({ data: { content: 'response' } }),
            disconnect: vi.fn().mockResolvedValue(undefined),
        };

        const { MockCopilotClient, mockClient } = createMockSDKModule(mockSession);
        const serviceAny = service as any;
        createSdkClientMock.mockImplementation((opts: any) => new MockCopilotClient(opts));
        serviceAny.availabilityCache = { available: true, sdkPath: '/fake/sdk' };

        await service.sendMessage({
            prompt: 'Test disabled skills',
            workingDirectory: '/test',
            timeoutMs: 60000,
            loadDefaultMcpConfig: false,
            disabledSkills: ['impl', 'draft'],
        });

        expect(mockClient.createSession).toHaveBeenCalledTimes(1);
        const sessionOpts = mockClient.createSession.mock.calls[0][0];
        expect(sessionOpts.disabledSkills).toEqual(['impl', 'draft']);
    });

    // ========================================================================
    // sendMessage — both fields together
    // ========================================================================

    it('should forward both skillDirectories and disabledSkills', async () => {
        const mockSession = {
            sessionId: 'both-skills-test',
            sendAndWait: vi.fn().mockResolvedValue({ data: { content: 'response' } }),
            disconnect: vi.fn().mockResolvedValue(undefined),
        };

        const { MockCopilotClient, mockClient } = createMockSDKModule(mockSession);
        const serviceAny = service as any;
        createSdkClientMock.mockImplementation((opts: any) => new MockCopilotClient(opts));
        serviceAny.availabilityCache = { available: true, sdkPath: '/fake/sdk' };

        await service.sendMessage({
            prompt: 'Use filtered skills',
            workingDirectory: '/test',
            timeoutMs: 60000,
            loadDefaultMcpConfig: false,
            skillDirectories: ['/workspace/.github/skills'],
            disabledSkills: ['experimental-feature'],
        });

        expect(mockClient.createSession).toHaveBeenCalledTimes(1);
        const sessionOpts = mockClient.createSession.mock.calls[0][0];
        expect(sessionOpts.skillDirectories).toEqual(['/workspace/.github/skills']);
        expect(sessionOpts.disabledSkills).toEqual(['experimental-feature']);
    });

    // ========================================================================
    // sendMessage — omitted fields
    // ========================================================================

    it('should not include skill fields when not provided', async () => {
        const mockSession = {
            sessionId: 'no-skills-test',
            sendAndWait: vi.fn().mockResolvedValue({ data: { content: 'response' } }),
            disconnect: vi.fn().mockResolvedValue(undefined),
        };

        const { MockCopilotClient, mockClient } = createMockSDKModule(mockSession);
        const serviceAny = service as any;
        createSdkClientMock.mockImplementation((opts: any) => new MockCopilotClient(opts));
        serviceAny.availabilityCache = { available: true, sdkPath: '/fake/sdk' };

        await service.sendMessage({
            prompt: 'No skills',
            workingDirectory: '/test',
            timeoutMs: 60000,
            loadDefaultMcpConfig: false,
        });

        expect(mockClient.createSession).toHaveBeenCalledTimes(1);
        const sessionOpts = mockClient.createSession.mock.calls[0][0];
        expect(sessionOpts.skillDirectories).toBeUndefined();
        expect(sessionOpts.disabledSkills).toBeUndefined();
    });

    // ========================================================================
    // sendMessage — empty arrays are not forwarded
    // ========================================================================

    it('forwards an empty skill directory list (no skills) but not an empty deny-list', async () => {
        const mockSession = {
            sessionId: 'empty-skills-test',
            sendAndWait: vi.fn().mockResolvedValue({ data: { content: 'response' } }),
            disconnect: vi.fn().mockResolvedValue(undefined),
        };

        const { MockCopilotClient, mockClient } = createMockSDKModule(mockSession);
        const serviceAny = service as any;
        createSdkClientMock.mockImplementation((opts: any) => new MockCopilotClient(opts));
        serviceAny.availabilityCache = { available: true, sdkPath: '/fake/sdk' };

        await service.sendMessage({
            prompt: 'Empty skills',
            workingDirectory: '/test',
            timeoutMs: 60000,
            loadDefaultMcpConfig: false,
            skillDirectories: [],
            disabledSkills: [],
        });

        expect(mockClient.createSession).toHaveBeenCalledTimes(1);
        const sessionOpts = mockClient.createSession.mock.calls[0][0];
        // An explicit [] tells the SDK to load no skill folders (sandbox chats rely on it).
        expect(sessionOpts.skillDirectories).toEqual([]);
        expect(sessionOpts.disabledSkills).toBeUndefined();
    });

    // ========================================================================
    // sendMessage — streaming path
    // ========================================================================

    it('should forward skillDirectories and disabledSkills in streaming mode', async () => {
        const { session, dispatchEvent } = createStreamingMockSession('skills-streaming');
        const { MockCopilotClient, mockClient } = createMockSDKModule(session);
        const serviceAny = service as any;
        createSdkClientMock.mockImplementation((opts: any) => new MockCopilotClient(opts));
        serviceAny.availabilityCache = { available: true, sdkPath: '/fake/sdk' };

        const sendPromise = service.sendMessage({
            prompt: 'Stream with skills',
            workingDirectory: '/test',
            streaming: true,
            loadDefaultMcpConfig: false,
            skillDirectories: ['/ws/.github/skills'],
            disabledSkills: ['debug-tool'],
        });

        await new Promise(r => setTimeout(r, 50));

        dispatchEvent({ type: 'assistant.message_delta', data: { deltaContent: 'done' } });
        dispatchEvent({ type: 'session.idle', data: {} });

        await sendPromise;

        expect(mockClient.createSession).toHaveBeenCalledTimes(1);
        const sessionOpts = mockClient.createSession.mock.calls[0][0];
        expect(sessionOpts.skillDirectories).toEqual(['/ws/.github/skills']);
        expect(sessionOpts.disabledSkills).toEqual(['debug-tool']);
    });
});
