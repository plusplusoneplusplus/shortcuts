import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startLiveRead, type LiveRead } from '../../../src/react/api/liveRead';
import { getSpaCocClient } from '../../../src/react/api/cocClient';
import { emitServerChange, serverChangesFake } from '../../helpers/server-changes';

function setVisibility(state: 'visible' | 'hidden') {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
    document.dispatchEvent(new Event('visibilitychange'));
}

describe('startLiveRead', () => {
    let live: LiveRead | undefined;
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => {
        live?.stop();
        live = undefined;
        serverChangesFake.live = false;
        location.hash = '';
        setVisibility('visible');
        vi.useRealTimers();
    });

    it('reads now, then on the interval, until stopped', async () => {
        const read = vi.fn();
        live = startLiveRead({ read, everyMs: 1000 });
        expect(read).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(2000);
        expect(read).toHaveBeenCalledTimes(3);
        live.stop();
        await vi.advanceTimersByTimeAsync(2000);
        live.refresh();
        expect(read).toHaveBeenCalledTimes(3);
    });

    it('waits one interval when the caller has just read', async () => {
        const read = vi.fn();
        live = startLiveRead({ read, everyMs: 1000, readNow: false });
        expect(read).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1000);
        expect(read).toHaveBeenCalledTimes(1);
    });

    it('skips ticks during a read and runs one more read for refreshes asked meanwhile', async () => {
        let finish!: () => void;
        const read = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
        live = startLiveRead({ read, everyMs: 1000 });
        await vi.advanceTimersByTimeAsync(3000);
        expect(read).toHaveBeenCalledTimes(1);
        live.refresh();
        live.refresh();
        expect(read).toHaveBeenCalledTimes(1);
        finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(read).toHaveBeenCalledTimes(2);
        finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(read).toHaveBeenCalledTimes(2);
    });

    it('keeps going after a read fails', async () => {
        const read = vi.fn().mockRejectedValue(new Error('offline'));
        live = startLiveRead({ read, everyMs: 1000 });
        await vi.advanceTimersByTimeAsync(1000);
        expect(read).toHaveBeenCalledTimes(2);
    });

    it('reads nothing while the page is hidden and catches up once on return', async () => {
        const read = vi.fn();
        live = startLiveRead({ read, everyMs: 1000 });
        setVisibility('hidden');
        await vi.advanceTimersByTimeAsync(5000);
        expect(read).toHaveBeenCalledTimes(1);
        setVisibility('visible');
        expect(read).toHaveBeenCalledTimes(2);
    });

    it('does not read on return when no tick was missed', () => {
        const read = vi.fn();
        live = startLiveRead({ read, everyMs: 1000 });
        setVisibility('hidden');
        setVisibility('visible');
        expect(read).toHaveBeenCalledTimes(1);
    });

    it('pauses behind the Admin dialog unless the view is part of Admin', async () => {
        const behind = vi.fn();
        const inside = vi.fn();
        location.hash = '#admin';
        live = startLiveRead({ read: behind, everyMs: 1000, readNow: false });
        const admin = startLiveRead({ read: inside, everyMs: 1000, readNow: false, inAdmin: true });
        await vi.advanceTimersByTimeAsync(1000);
        expect(behind).not.toHaveBeenCalled();
        expect(inside).toHaveBeenCalledTimes(1);
        admin.stop();
        location.hash = '#projects';
        window.dispatchEvent(new HashChangeEvent('hashchange'));
        expect(behind).toHaveBeenCalledTimes(1);
    });

    describe('with server signals', () => {
        const start = (read: () => unknown, extra = {}) => startLiveRead({
            read, everyMs: 1000,
            signals: { client: getSpaCocClient(), topics: ['chats'], gapMs: 500, everyMs: 10_000, ...extra },
        });

        it('reads on the slow interval while signals are live, on the short one otherwise', async () => {
            serverChangesFake.live = true;
            const read = vi.fn();
            live = start(read);
            await vi.advanceTimersByTimeAsync(9000);
            expect(read).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(1000);
            expect(read).toHaveBeenCalledTimes(2);
            serverChangesFake.live = false;
            await vi.advanceTimersByTimeAsync(1000);
            expect(read).toHaveBeenCalledTimes(3);
        });

        it('folds a burst of signals into one read after the gap', async () => {
            serverChangesFake.live = true;
            const read = vi.fn();
            const onSignal = vi.fn();
            live = start(read, { onSignal });
            emitServerChange('chats');
            emitServerChange('chats');
            expect(onSignal).toHaveBeenCalledTimes(2);
            expect(read).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(500);
            expect(read).toHaveBeenCalledTimes(2);
        });

        it('ignores signals about something else', async () => {
            serverChangesFake.live = true;
            const read = vi.fn();
            live = start(read, { concerns: (ids: string[]) => ids.includes('mine') });
            emitServerChange('chats', ['other']);
            await vi.advanceTimersByTimeAsync(600);
            expect(read).toHaveBeenCalledTimes(1);
            emitServerChange('chats', ['mine']);
            await vi.advanceTimersByTimeAsync(0);
            expect(read).toHaveBeenCalledTimes(2);
        });

        it('reads on return for a signal that arrived while hidden', async () => {
            serverChangesFake.live = true;
            const read = vi.fn();
            live = start(read);
            await vi.advanceTimersByTimeAsync(0);
            setVisibility('hidden');
            emitServerChange('chats');
            setVisibility('visible');
            expect(read).toHaveBeenCalledTimes(2);
        });
    });
});
