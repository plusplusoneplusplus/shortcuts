import type { BrowserCdpEventListener } from '../../browser-control';

/** Shortest time between two frames. */
const FRAME_MS = 50;
/** How long the page must stay still before a sharp picture replaces the last frame. */
const STILL_MS = 250;

export interface FrameViewer {
    /** The viewer's pixel ratio. */
    scale: number;
    /** Sends one JPEG. The next one waits until the viewer calls `drawn`. */
    send(jpeg: Buffer): void;
}

interface ScreencastFrame {
    data: string;
    sessionId: number;
    metadata: { deviceWidth: number; deviceHeight: number };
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
 * Chromium also sends frames when nothing changed, such as after each picture; those go no further.
 */
export class TabScreencast {
    private readonly viewers = new Map<FrameViewer, { busy: boolean; next?: Buffer }>();
    private latest?: Buffer;
    private receivedAt = 0;
    private unacknowledged?: number;
    private still?: ReturnType<typeof setTimeout>;
    private readonly offEvents: () => void;

    constructor(private readonly page: ScreencastPage) {
        this.offEvents = page.onCdpEvent((method, params, session) => {
            if (method === 'Page.screencastFrame' && session === undefined) this.receive(params as unknown as ScreencastFrame);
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

    private receive({ data, sessionId, metadata }: ScreencastFrame): void {
        this.unacknowledged = sessionId;
        this.receivedAt = Date.now();
        const frame = Buffer.from(data, 'base64');
        const { width, height } = this.page.size();
        // While Chromium takes a picture, its frames show the picture's view instead of the page's.
        const ofPage = metadata.deviceWidth === width && metadata.deviceHeight === height;
        if (!ofPage || this.latest?.equals(frame)) { this.acknowledge(); return; }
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
        try {
            const scale = Math.max(...[...this.viewers.keys()].map(viewer => viewer.scale));
            const { data } = await this.page.cdp('Page.captureScreenshot', { format: 'jpeg', quality: 80, clip: { x: 0, y: 0, ...this.page.size(), scale } }) as { data: string };
            // The page moved on meanwhile; it gets its own sharp picture once it is still.
            if (this.latest !== shown) return;
            const sharp = Buffer.from(data, 'base64');
            for (const viewer of this.viewers.keys()) this.offer(viewer, sharp);
        } catch { /* the page went away or is navigating; its next frame shows it */ }
    }
}
