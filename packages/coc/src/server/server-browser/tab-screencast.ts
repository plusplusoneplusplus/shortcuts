import type { BrowserCdpEventListener } from '../../browser-control';

/** Shortest time between two frames. */
const FRAME_MS = 50;
/** How long the page must stay still before a sharp picture replaces the last frame. */
const STILL_MS = 250;
/** Taking the sharp picture makes Chromium send frames of its own for about this long. */
const SETTLE_MS = 200;

export interface FrameViewer {
    /** The viewer's pixel ratio. */
    scale: number;
    /** Sends one JPEG. The next one waits until the viewer calls `drawn`. */
    send(jpeg: Buffer): void;
}

interface ScreencastPage {
    cdp(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
    onCdpEvent(listener: BrowserCdpEventListener): () => void;
    size(): { width: number; height: number };
}

/**
 * Streams a page to its viewers. A viewer that is behind gets only the newest frame, and Chromium
 * renders the next one only after somebody has drawn the last, so slow links never queue frames.
 * Moving pages are sent at one pixel per point; a still one is sent again at the viewer's own scale.
 */
export class TabScreencast {
    private readonly viewers = new Map<FrameViewer, { busy: boolean; next?: Buffer }>();
    private latest?: Buffer;
    private receivedAt = 0;
    private unacknowledged?: number;
    private still?: ReturnType<typeof setTimeout>;
    private settling = false;
    private held?: Buffer;
    private readonly offEvents: () => void;

    constructor(private readonly page: ScreencastPage) {
        this.offEvents = page.onCdpEvent((method, params, session) => {
            if (method === 'Page.screencastFrame' && session === undefined) this.receive(params as { data: string; sessionId: number });
        });
    }

    async watch(viewer: FrameViewer): Promise<void> {
        this.viewers.set(viewer, { busy: false });
        if (this.viewers.size > 1) {
            if (this.latest) this.offer(viewer, this.latest);
            return;
        }
        await this.page.cdp('Page.startScreencast', { format: 'jpeg', quality: 60 });
    }

    async unwatch(viewer: FrameViewer): Promise<void> {
        if (!this.viewers.delete(viewer)) return;
        if (this.viewers.size > 0) { this.acknowledge(); return; }
        clearTimeout(this.still);
        this.latest = undefined;
        this.unacknowledged = undefined;
        await this.page.cdp('Page.stopScreencast');
    }

    drawn(viewer: FrameViewer): void {
        const state = this.viewers.get(viewer);
        if (!state) return;
        const next = state.next;
        state.busy = false;
        state.next = undefined;
        if (next) this.offer(viewer, next);
        this.acknowledge();
    }

    dispose(): void {
        this.viewers.clear();
        this.offEvents();
        clearTimeout(this.still);
    }

    private receive({ data, sessionId }: { data: string; sessionId: number }): void {
        this.unacknowledged = sessionId;
        this.receivedAt = Date.now();
        const frame = Buffer.from(data, 'base64');
        if (this.settling) {
            this.held = frame;
            this.acknowledge();
        } else this.show(frame);
    }

    private show(frame: Buffer): void {
        this.latest = frame;
        for (const viewer of this.viewers.keys()) this.offer(viewer, frame);
        this.sharpenWhenStill();
    }

    private offer(viewer: FrameViewer, frame: Buffer): void {
        const state = this.viewers.get(viewer)!;
        if (state.busy) { state.next = frame; return; }
        state.busy = true;
        viewer.send(frame);
    }

    private acknowledge(): void {
        const sessionId = this.unacknowledged;
        if (sessionId === undefined) return;
        this.unacknowledged = undefined;
        setTimeout(() => { void this.page.cdp('Page.screencastFrameAck', { sessionId }).catch(() => {}); },
            Math.max(0, this.receivedAt + FRAME_MS - Date.now()));
    }

    private sharpenWhenStill(): void {
        clearTimeout(this.still);
        this.still = setTimeout(() => { void this.sharpen(); }, STILL_MS);
    }

    private async sharpen(): Promise<void> {
        const states = [...this.viewers.values()];
        if (states.length === 0) return;
        if (states.some(state => state.busy)) { this.sharpenWhenStill(); return; }
        const shown = this.latest;
        this.settling = true;
        this.held = undefined;
        try {
            const scale = Math.max(...[...this.viewers.keys()].map(viewer => viewer.scale));
            const { data } = await this.page.cdp('Page.captureScreenshot', { format: 'jpeg', quality: 80, clip: { x: 0, y: 0, ...this.page.size(), scale } }) as { data: string };
            const sharp = Buffer.from(data, 'base64');
            for (const viewer of this.viewers.keys()) this.offer(viewer, sharp);
            await new Promise(resolve => setTimeout(resolve, SETTLE_MS));
        } catch { /* the page went away or is navigating; its next frame shows it */ }
        this.settling = false;
        const held = this.held as Buffer | undefined;
        if (held && !(shown && held.equals(shown))) this.show(held);
    }
}
