import { describe, expect, it, vi } from 'vitest';
import { frontChatLock, ProcessOperationAdmission } from '../../src/server/processes/process-operation-admission';

type Stream = Parameters<typeof frontChatLock>[0] extends infer C ? NonNullable<C> extends { stream: infer S } ? S : never : never;

/** A channel whose lock is given at once, and held until its signal aborts. */
function channelOf(contended: boolean) {
    const signals: AbortSignal[] = [];
    const stream = vi.fn((_area: string, _op: string, _args: unknown, onLine: (line: unknown) => void, signal?: AbortSignal) => {
        signals.push(signal!);
        onLine({ contended });
        return new Promise<void>((_, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted'))));
    });
    return { signals, stream: stream as unknown as Stream & typeof stream };
}

describe('the lock per chat shared with coc-server', () => {
    it('is held during the operation only, and says whether it had to wait', async () => {
        const channel = channelOf(true);
        const admission = new ProcessOperationAdmission();
        admission.alsoHold(frontChatLock(channel));
        const seen = await admission.runExclusive('chat', async contended => [contended, channel.signals[0].aborted]);
        expect(seen).toEqual([true, false]);
        expect(channel.signals[0].aborted).toBe(true);
        expect(channel.stream.mock.calls[0].slice(0, 3)).toEqual(['chat_delivery', 'lock', { chat: 'chat' }]);
    });

    it('is given back when the operation fails', async () => {
        const channel = channelOf(false);
        const admission = new ProcessOperationAdmission();
        admission.alsoHold(frontChatLock(channel));
        await expect(admission.runExclusive('chat', async () => { throw new Error('broken'); })).rejects.toThrow('broken');
        expect(channel.signals[0].aborted).toBe(true);
        expect(await admission.runExclusive('chat', async contended => contended)).toBe(false);
    });

    it('fails the operation without running it when coc-server gives no lock', async () => {
        const admission = new ProcessOperationAdmission();
        const stream = vi.fn(() => Promise.resolve());
        admission.alsoHold(frontChatLock({ stream: stream as unknown as Stream }));
        const operation = vi.fn(async () => {});
        await expect(admission.runExclusive('chat', operation)).rejects.toThrow('coc-server gave no lock');
        expect(operation).not.toHaveBeenCalled();
    });
});
