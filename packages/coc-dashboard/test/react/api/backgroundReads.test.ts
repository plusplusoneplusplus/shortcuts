import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { afterOpenChat, BACKGROUND_READ_DELAY_MS, holdBackgroundReads, releaseBackgroundReads } from '../../../src/react/api/backgroundReads';

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
    releaseBackgroundReads();
    vi.useRealTimers();
});

describe('background reads', () => {
    it('wait for the first chat messages on a project page', async () => {
        holdBackgroundReads('#repos/proj');
        const read = vi.fn().mockResolvedValue('ok');
        const result = afterOpenChat(read);
        await vi.advanceTimersByTimeAsync(BACKGROUND_READ_DELAY_MS - 1);
        expect(read).not.toHaveBeenCalled();
        releaseBackgroundReads();
        await expect(result).resolves.toBe('ok');
        expect(read).toHaveBeenCalledTimes(1);
    });

    it('start after 3 seconds when the chat is still loading', async () => {
        holdBackgroundReads('#repos/proj/chats/proc');
        const read = vi.fn().mockResolvedValue(1);
        void afterOpenChat(read);
        await vi.advanceTimersByTimeAsync(BACKGROUND_READ_DELAY_MS);
        expect(read).toHaveBeenCalledTimes(1);
    });

    it('do not wait on pages that open no chat', async () => {
        for (const hash of ['', '#inbox', '#repos/proj/chats', '#repos/proj/chats/', '#repos/proj/git', '#repos/proj/explorer', '#repos/proj/settings', '#repos/proj/schedules', '#repos/proj/remote-chats/link']) {
            holdBackgroundReads(hash);
            const read = vi.fn().mockResolvedValue(1);
            void afterOpenChat(read);
            expect(read).toHaveBeenCalledTimes(1);
        }
    });

    it('holds on a project page and its own chats', async () => {
        for (const hash of ['#repos/proj', '#repos/proj/project', '#repos/proj/chats/c1', '#repos/proj/activity/c1', '#repos/proj/remote-chats/l/p']) {
            holdBackgroundReads(hash);
            const read = vi.fn().mockResolvedValue(1);
            void afterOpenChat(read);
            expect(read).not.toHaveBeenCalled();
            releaseBackgroundReads();
        }
    });

    it('release at once when the user moves to a page without a chat', async () => {
        holdBackgroundReads('#repos/proj');
        const read = vi.fn().mockResolvedValue(1);
        void afterOpenChat(read);
        window.location.hash = '#repos/proj/git';
        window.dispatchEvent(new HashChangeEvent('hashchange'));
        await vi.advanceTimersByTimeAsync(0);
        expect(read).toHaveBeenCalledTimes(1);
    });
});
