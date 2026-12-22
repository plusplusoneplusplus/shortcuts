/**
 * Tests for the CLI AI invoker factory.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
    createCLIAIInvoker,
} from '../src/ai-invoker';

// Module-level mock for getCopilotSDKService to capture SendMessageOptions
const mockSendMessageCapture = vi.fn().mockResolvedValue({ success: true, response: 'ok' });
const mockIsAvailableCapture = vi.fn().mockResolvedValue({ available: true });
const mockServiceCapture = {
    sendMessage: mockSendMessageCapture,
    isAvailable: mockIsAvailableCapture,
};

vi.mock('../src/agents', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../src/agents')>();
    return {
        ...actual,
        sdkServiceRegistry: { getOrThrow: () => mockServiceCapture },
    };
});

describe('AI Invoker', () => {
    // ========================================================================
    // mcpServers and loadDefaultMcpConfig SendMessageOptions
    // ========================================================================

    describe('mcpServers and loadDefaultMcpConfig in SendMessageOptions', () => {
        beforeEach(() => {
            mockSendMessageCapture.mockReset();
            mockSendMessageCapture.mockResolvedValue({ success: true, response: 'ok' });
        });

        it('should set loadDefaultMcpConfig=false and forward mcpServers when mcpServers is defined', async () => {
            const mcpServers = {
                github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
            };
            const invoker = createCLIAIInvoker({ mcpServers });
            await invoker('test prompt');

            expect(mockSendMessageCapture).toHaveBeenCalledOnce();
            const [sendOptions] = mockSendMessageCapture.mock.calls[0];
            expect(sendOptions.loadDefaultMcpConfig).toBe(false);
            expect(sendOptions.mcpServers).toEqual(mcpServers);
        });

        it('should set loadDefaultMcpConfig=false and forward empty mcpServers when mcpServers is {}', async () => {
            const invoker = createCLIAIInvoker({ mcpServers: {} });
            await invoker('test prompt');

            const [sendOptions] = mockSendMessageCapture.mock.calls[0];
            expect(sendOptions.loadDefaultMcpConfig).toBe(false);
            expect(sendOptions.mcpServers).toEqual({});
        });

        it('should preserve loadDefaultMcpConfig=true when mcpServers is undefined and loadMcpConfig is not set', async () => {
            const invoker = createCLIAIInvoker({});
            await invoker('test prompt');

            const [sendOptions] = mockSendMessageCapture.mock.calls[0];
            expect(sendOptions.loadDefaultMcpConfig).toBe(true);
            expect(sendOptions.mcpServers).toBeUndefined();
        });

        it('should respect loadMcpConfig=false when mcpServers is undefined', async () => {
            const invoker = createCLIAIInvoker({ loadMcpConfig: false });
            await invoker('test prompt');

            const [sendOptions] = mockSendMessageCapture.mock.calls[0];
            expect(sendOptions.loadDefaultMcpConfig).toBe(false);
            expect(sendOptions.mcpServers).toBeUndefined();
        });

        it('should override loadMcpConfig with loadDefaultMcpConfig=false when mcpServers is defined', async () => {
            // Even if loadMcpConfig is explicitly true, mcpServers presence takes precedence
            const mcpServers = { server1: { command: 'npx', args: ['server1'] } };
            const invoker = createCLIAIInvoker({ mcpServers, loadMcpConfig: true });
            await invoker('test prompt');

            const [sendOptions] = mockSendMessageCapture.mock.calls[0];
            expect(sendOptions.loadDefaultMcpConfig).toBe(false);
            expect(sendOptions.mcpServers).toEqual(mcpServers);
        });
    });

    // ========================================================================
    // onToolEvent forwarding
    // ========================================================================

    describe('onToolEvent forwarding', () => {
        beforeEach(() => {
            mockSendMessageCapture.mockReset();
            mockSendMessageCapture.mockResolvedValue({ success: true, response: 'ok' });
        });

        it('should forward onToolEvent from invokerOptions to SendMessageOptions', async () => {
            const handler = vi.fn();
            const invoker = createCLIAIInvoker({});
            await invoker('prompt', { onToolEvent: handler });

            expect(mockSendMessageCapture).toHaveBeenCalledOnce();
            const [sendOptions] = mockSendMessageCapture.mock.calls[0];
            // caller's handler is forwarded straight through
            expect(typeof sendOptions.onToolEvent).toBe('function');
            const mockEvent = { type: 'tool-start' as const, toolName: 'grep', toolCallId: 'c1', parameters: {} };
            sendOptions.onToolEvent(mockEvent);
            expect(handler).toHaveBeenCalledWith(mockEvent);
        });

        it('should leave onToolEvent undefined on SendMessageOptions when not provided', async () => {
            const invoker = createCLIAIInvoker({});
            await invoker('prompt');

            expect(mockSendMessageCapture).toHaveBeenCalledOnce();
            const [sendOptions] = mockSendMessageCapture.mock.calls[0];
            expect(sendOptions.onToolEvent).toBeUndefined();
        });
    });
});
