/** `thread.start`: a sandbox made for the sender always names the sender as its origin. */

import { describe, expect, it, vi } from 'vitest';
import { SandboxError } from '../../../src/server/sandboxes/sandbox-service';
import type { PeerHandler } from '../../../src/server/peers/peer-channel';
import { registerThreadStart, startedSandbox, THREAD_START, type ThreadStartResult } from '../../../src/server/peers/thread-start';

describe('thread.start', () => {
    it('creates the sandbox with the sender as origin server and answers with it', async () => {
        let handler: PeerHandler | undefined;
        const start = vi.fn(async (request: any) => ({ id: 'sb1', origin: request.origin }) as any);
        registerThreadStart({ on: (type: string, h: PeerHandler) => { expect(type).toBe(THREAD_START); handler = h; } } as never, start);
        const answer = await handler!({ id: 'e', type: THREAD_START, from: 'home-id', createdAt: '',
            payload: { repos: [{ url: 'https://github.com/o/r' }], origin: { server: 'someone-else', project: 'group-p' }, firstChat: { content: 'Go' } } });
        expect(start).toHaveBeenCalledWith(expect.objectContaining({ origin: { server: 'home-id', project: 'group-p' }, firstChat: { content: 'Go' } }));
        expect(answer).toEqual({ sandbox: { id: 'sb1', origin: { server: 'home-id', project: 'group-p' } } });
        await expect(handler!({ id: 'e2', type: THREAD_START, from: 'home-id', createdAt: '', payload: null })).rejects.toThrow('malformed');
    });

    it('answers a refusal as one, and leaves any other failure an error', async () => {
        let handler: PeerHandler | undefined;
        const start = vi.fn().mockRejectedValueOnce(new SandboxError(429, 'Sandbox limit reached')).mockRejectedValueOnce(new Error('disk I/O error'));
        registerThreadStart({ on: (_type: string, h: PeerHandler) => { handler = h; } } as never, start);
        const ask = () => handler!({ id: 'e', type: THREAD_START, from: 'home-id', createdAt: '', payload: { repos: [] } });
        const answer = await ask() as ThreadStartResult;
        expect(() => startedSandbox(answer)).toThrow(expect.objectContaining({ status: 429, message: 'Sandbox limit reached' }));
        await expect(ask()).rejects.toThrow('disk I/O error');
    });
});
