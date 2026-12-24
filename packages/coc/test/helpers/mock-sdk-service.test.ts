/**
 * Smoke tests for shared mock-sdk-service helpers.
 */

import { describe, it, expect, vi } from 'vitest';
import {
    createMockSDKService,
    createMockBridge,
    createUnavailableMock,
    createStreamingMock,
    createFailingMock,
    createExpiredSessionBridge,
} from './mock-sdk-service';

describe('mock-sdk-service helpers', () => {
    describe('createMockSDKService', () => {
        it('should return object with all SDK mocks and resetAll', () => {
            const result = createMockSDKService();
            expect(result.mockSendMessage).toBeDefined();
            expect(result.mockTitleSendMessage).toBeDefined();
            expect(result.mockIsAvailable).toBeDefined();
            expect(result.resetAll).toBeInstanceOf(Function);
            expect(result.service.sendMessage).toBeDefined();
            expect(result.service.isAvailable).toBe(result.mockIsAvailable);
        });

        it('should use default responses when no options provided', async () => {
            const result = createMockSDKService();
            const available = await result.mockIsAvailable();
            expect(available).toEqual({ available: true });

            const msg = await result.mockSendMessage();
            expect(msg).toEqual({ success: true, response: 'AI response text', sessionId: 'session-123' });
        });

        it('should route title-generation prompts to the dedicated title mock', async () => {
            const result = createMockSDKService();
            const response = await result.service.sendMessage({
                prompt: 'Summarise the following conversation as a short title (max 8 words, no quotes or final period).',
            } as any);
            expect(response).toEqual({ success: true, response: 'Generated Title', sessionId: 'title-session' });
            expect(result.mockTitleSendMessage).toHaveBeenCalledOnce();
            expect(result.mockSendMessage).not.toHaveBeenCalled();
        });

        it('should configure isAvailable to return { available: false }', async () => {
            const result = createMockSDKService({ available: false });
            const available = await result.mockIsAvailable();
            expect(available).toEqual({ available: false });
        });

        it('should configure custom sendMessage response', async () => {
            const result = createMockSDKService({
                sendMessageResponse: { success: false, error: 'test error' },
            });
            const msg = await result.mockSendMessage();
            expect(msg).toEqual({ success: false, error: 'test error' });
        });

        it('should restore mocks to initial configured state via resetAll', async () => {
            const result = createMockSDKService({ available: false });

            // Override
            result.mockIsAvailable.mockResolvedValue({ available: true });
            expect(await result.mockIsAvailable()).toEqual({ available: true });

            // Reset
            result.resetAll();
            expect(await result.mockIsAvailable()).toEqual({ available: false });
        });
    });

    describe('createMockBridge', () => {
        it('should return object with executeFollowUp, isSessionAlive, and enqueue', () => {
            const bridge = createMockBridge();
            expect(bridge.executeFollowUp).toBeDefined();
            expect(bridge.isSessionAlive).toBeDefined();
            expect(bridge.enqueue).toBeDefined();
        });

        it('should have default implementations', async () => {
            const bridge = createMockBridge();
            await expect(bridge.executeFollowUp('id', 'msg')).resolves.toBeUndefined();
            await expect(bridge.isSessionAlive('id')).resolves.toBe(true);
            await expect(bridge.enqueue!({ type: 'chat', priority: 'normal', payload: { kind: 'chat', prompt: 'test', processId: 'pid' }, config: {} })).resolves.toBe('mock-task-id');
        });

        it('should accept overrides', async () => {
            const bridge = createMockBridge({
                isSessionAlive: vi.fn().mockResolvedValue(false),
            });
            await expect(bridge.isSessionAlive('id')).resolves.toBe(false);
        });
    });

    describe('preset factories', () => {
        it('createUnavailableMock should have isAvailable return { available: false }', async () => {
            const result = createUnavailableMock();
            expect(await result.mockIsAvailable()).toEqual({ available: false });
        });

        it('createStreamingMock should invoke onStreamingChunk for each chunk', async () => {
            const result = createStreamingMock(['Hello ', 'World']);
            const chunks: string[] = [];
            const response = await result.mockSendMessage('prompt', {
                onStreamingChunk: (c: string) => chunks.push(c),
            });
            expect(chunks).toEqual(['Hello ', 'World']);
            expect(response.response).toBe('Hello World');
        });

        it('createFailingMock should have sendMessage return failure', async () => {
            const result = createFailingMock('rate limited');
            const msg = await result.mockSendMessage();
            expect(msg).toEqual({ success: false, error: 'rate limited' });
        });

        it('createExpiredSessionBridge should have isSessionAlive return false', async () => {
            const bridge = createExpiredSessionBridge();
            await expect(bridge.isSessionAlive('id')).resolves.toBe(false);
        });
    });
});
