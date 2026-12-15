import { afterEach, describe, expect, it, vi } from 'vitest';
import { observeChatRequest } from '../../../../src/react/features/chat/observeChatRequest';

afterEach(() => vi.useRealTimers());

describe('slow chat writes', () => {
    it('warns after five seconds and returns the original late result once', async () => {
        vi.useFakeTimers();
        let resolve!: (value: string[]) => void;
        const request = new Promise<string[]>(done => { resolve = done; });
        const slow = vi.fn();
        const result = observeChatRequest(request, slow, new AbortController().signal);
        await vi.advanceTimersByTimeAsync(4_999);
        expect(slow).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(slow).toHaveBeenCalledTimes(1);
        resolve(['restored message']);
        expect(await result).toEqual(['restored message']);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('preserves rejection and cancels the warning timer on fast completion', async () => {
        vi.useFakeTimers();
        const slow = vi.fn();
        await expect(observeChatRequest(Promise.reject(new Error('offline')), slow, new AbortController().signal)).rejects.toThrow('offline');
        await vi.advanceTimersByTimeAsync(5_000);
        expect(slow).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('disposal cancels feedback without cancelling the write result', async () => {
        vi.useFakeTimers();
        const scope = new AbortController();
        let resolve!: () => void;
        const slow = vi.fn();
        const result = observeChatRequest(new Promise<void>(done => { resolve = done; }), slow, scope.signal);
        scope.abort();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(slow).not.toHaveBeenCalled();
        resolve();
        await result;
        expect(vi.getTimerCount()).toBe(0);
    });
});
