import { describe, it, expect } from 'vitest';
import type { AIProcess } from '@plusplusoneplusplus/forge';
import { toSandboxChat } from '../../../src/server/sandboxes/sandbox-service';

describe('sandbox chat lifecycle status', () => {
    it.each(['completed', 'failed', 'cancelled'] as const)('does not expose old pending questions after %s', status => {
        const chat = toSandboxChat({ id: 'chat', status, pendingAskUser: [{ id: 'old' }], startTime: new Date() } as AIProcess);
        expect(chat.status).toBe(status);
        expect(chat.pendingAskUserCount).toBeUndefined();
    });

    it('keeps a current running question', () => {
        const chat = toSandboxChat({ id: 'chat', status: 'running', pendingAskUser: [{ id: 'current' }], startTime: new Date() } as AIProcess);
        expect(chat.pendingAskUserCount).toBe(1);
    });
});
