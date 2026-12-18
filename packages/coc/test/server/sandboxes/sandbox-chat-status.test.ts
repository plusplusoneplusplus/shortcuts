import { describe, it, expect } from 'vitest';
import type { AIProcess } from '@plusplusoneplusplus/forge';
import { toSandboxChat } from '../../../src/server/sandboxes/sandbox-service';

describe('sandbox chat lifecycle status', () => {
    it.each(['completed', 'failed', 'cancelled'] as const)('does not expose old pending questions after %s', status => {
        const chat = toSandboxChat({ id: 'chat', status, pendingAskUser: [{ id: 'old' }], startTime: new Date() } as AIProcess);
        expect(chat.status).toBe(status);
        expect(chat.pendingAskUserCount).toBeUndefined();
    });

    it.each(['completed', 'failed'] as const)('keeps a posted question open after %s', status => {
        const chat = toSandboxChat({ id: 'chat', status, pendingAskUser: [{ id: 'old', batchId: 'b0' }, { id: 'posted', batchId: 'b1', detached: true }], startTime: new Date() } as unknown as AIProcess);
        expect(chat.pendingAskUserCount).toBe(1);
        expect(chat.pendingAskUserBatchId).toBe('b1');
    });

    it('keeps a current running question', () => {
        const chat = toSandboxChat({ id: 'chat', status: 'running', pendingAskUser: [{ id: 'current' }], startTime: new Date() } as AIProcess);
        expect(chat.pendingAskUserCount).toBe(1);
    });

    it('shows a pending restart resume only while the interrupted run is still failed', () => {
        const restartResume = { interruptedAt: '2026-12-14T01:00:01.000Z', firesAt: '2026-12-14T01:00:11.000Z', attempt: 1, wakeupId: 'restart-resume_a' };
        const failed = toSandboxChat({ id: 'chat', status: 'failed', metadata: { type: 'chat', restartResume }, startTime: new Date() } as AIProcess);
        expect(failed.restartResumeAt).toBe('2026-12-14T01:00:11.000Z');
        const fired = toSandboxChat({ id: 'chat', status: 'failed', metadata: { type: 'chat', restartResume: { ...restartResume, fired: true } }, startTime: new Date() } as AIProcess);
        expect(fired.restartResumeAt).toBeUndefined();
        const running = toSandboxChat({ id: 'chat', status: 'running', metadata: { type: 'chat', restartResume }, startTime: new Date() } as AIProcess);
        expect(running.restartResumeAt).toBeUndefined();
    });

    it('shows a usage-limit wait only while failed with a known end', () => {
        const retry = { provider: 'codex', failedAt: '2026-12-14T01:00:00.000Z', firesAt: '2026-12-14T09:07:00.000Z', resetsAt: '2026-12-14T09:06:00.000Z', attempt: 1, wakeupId: 'w' };
        const waiting = toSandboxChat({ id: 'chat', status: 'failed', metadata: { type: 'chat', usageLimitRetry: retry }, startTime: new Date() } as AIProcess);
        expect(waiting.usageLimitRetryAt).toBe(retry.firesAt);
        expect(waiting.usageLimitProvider).toBe('codex');
        const noEnd = toSandboxChat({ id: 'chat', status: 'failed', metadata: { type: 'chat', usageLimitRetry: { ...retry, resetsAt: undefined } }, startTime: new Date() } as AIProcess);
        expect(noEnd.usageLimitRetryAt).toBeUndefined();
        const cancelled = toSandboxChat({ id: 'chat', status: 'failed', metadata: { type: 'chat' }, startTime: new Date() } as AIProcess);
        expect(cancelled.usageLimitRetryAt).toBeUndefined();
    });
});
