import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TabScreencast, type FrameViewer } from '../../../src/server/server-browser/tab-screencast';

function page() {
    let listener: (method: string, params: Record<string, unknown>, session?: string) => void = () => {};
    let id = 0;
    const cdp = vi.fn(async (method: string) => method === 'Page.captureScreenshot' ? { data: Buffer.from('sharp').toString('base64') } : {});
    return {
        cdp, size: () => ({ width: 100, height: 50 }),
        onCdpEvent: (next: typeof listener) => { listener = next; return () => {}; },
        frame: (text: string, deviceWidth = 100, deviceHeight = 50) => listener('Page.screencastFrame', { data: Buffer.from(text).toString('base64'), sessionId: ++id, metadata: { deviceWidth, deviceHeight } }),
        calls: (method: string) => cdp.mock.calls.filter(call => call[0] === method).length,
    };
}
const viewer = () => {
    const frames: string[] = [];
    return { frames, scale: 2, send: (jpeg: Buffer) => { frames.push(String(jpeg)); } } satisfies FrameViewer & { frames: string[] };
};

describe('TabScreencast', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it('sends the next frame only once the last was drawn, and skips to the newest', async () => {
        const tab = page();
        const cast = new TabScreencast(tab);
        const slow = viewer();
        await cast.watch(slow);
        tab.frame('1');
        await vi.advanceTimersByTimeAsync(100);
        expect(tab.calls('Page.screencastFrameAck')).toBe(0);
        cast.drawn(slow);
        await vi.advanceTimersByTimeAsync(100);
        expect(tab.calls('Page.screencastFrameAck')).toBe(1);
        tab.frame('2');
        tab.frame('3');
        tab.frame('4');
        expect(slow.frames).toEqual(['1', '2']);
        cast.drawn(slow);
        expect(slow.frames).toEqual(['1', '2', '4']);
    });

    it('does not let a slow viewer hold back a fast one, and stops with the last', async () => {
        const tab = page();
        const cast = new TabScreencast(tab);
        const [slow, fast] = [viewer(), viewer()];
        await cast.watch(slow);
        tab.frame('1');
        await cast.watch(fast);
        expect(fast.frames).toEqual(['1']);
        cast.drawn(fast);
        tab.frame('2');
        expect(fast.frames).toEqual(['1', '2']);
        expect(slow.frames).toEqual(['1']);
        await cast.unwatch(slow);
        expect(tab.calls('Page.stopScreencast')).toBe(0);
        await cast.unwatch(fast);
        expect(tab.calls('Page.startScreencast')).toBe(1);
        expect(tab.calls('Page.stopScreencast')).toBe(1);
    });

    it("sharpens a still page once, ignoring the screenshot's own frames however late, but not real changes", async () => {
        const tab = page();
        const cast = new TabScreencast(tab);
        const watching = viewer();
        await cast.watch(watching);
        tab.frame('same');
        cast.drawn(watching);
        await vi.advanceTimersByTimeAsync(260);
        expect(watching.frames).toEqual(['same', 'sharp']);
        cast.drawn(watching);
        for (const late of [0, 1000]) {
            await vi.advanceTimersByTimeAsync(late);
            tab.frame("the screenshot's view", 200, 100);
            tab.frame('same');
        }
        await vi.advanceTimersByTimeAsync(2000);
        expect(watching.frames).toEqual(['same', 'sharp']);
        expect(tab.calls('Page.screencastFrameAck')).toBeGreaterThan(2);
        tab.frame('moved');
        expect(watching.frames).toEqual(['same', 'sharp', 'moved']);
    });

    it('drops a sharp picture that is older than the last frame', async () => {
        const tab = page();
        const cast = new TabScreencast(tab);
        const watching = viewer();
        await cast.watch(watching);
        tab.frame('1');
        cast.drawn(watching);
        let finish!: (result: { data: string }) => void;
        tab.cdp.mockImplementationOnce(async () => ({})).mockImplementationOnce(() => new Promise<{ data: string }>(resolve => { finish = resolve; }));
        await vi.advanceTimersByTimeAsync(260);
        tab.frame('2');
        cast.drawn(watching);
        finish({ data: Buffer.from('sharp 1').toString('base64') });
        await vi.advanceTimersByTimeAsync(300);
        expect(watching.frames).toEqual(['1', '2', 'sharp']);
    });
});
