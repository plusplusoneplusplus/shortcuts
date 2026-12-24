import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { BROWSER_STREAM_OFF, type BrowserPinsReport, type BrowserStreamClientMessage, type BrowserStreamServerMessage, type BrowserStreamTab } from '@plusplusoneplusplus/coc-shared/coc';
import { BrowserStreamServer } from '../../../src/server/server-browser/browser-stream-server';
import { findChromium } from '@plusplusoneplusplus/coc-native';
import { ServerBrowser } from '../../../src/server/server-browser/server-browser';
import { ServerBrowserRuntime } from '../../../src/server/server-browser/server-browser-runtime';
import type { ServerBrowserTab } from '../../../src/server/server-browser/server-browser-tab';

function installedChromium(): string | undefined {
    try { return findChromium(); } catch { return undefined; }
}

const store = { getProcess: async (id: string) => (id === 'p' || id === 'q' ? { id, metadata: { workspaceId: 'ws' } } : undefined) as never };
/** The minute the server itself allows Chromium, whose first start on a busy Windows machine can take over 30 seconds, and time to load the page. */
const CHROMIUM_START_MS = 80_000;
const eventually = <T>(check: () => T, timeout = 10_000) => vi.waitFor(check, { timeout, interval: 20 });

/** Width and height of a JPEG. */
function jpegSize(jpeg: Buffer): [number, number] {
    for (let at = 2; at < jpeg.length; at += 2 + jpeg.readUInt16BE(at + 2)) {
        if (jpeg[at + 1] >= 0xc0 && jpeg[at + 1] <= 0xc3) return [jpeg.readUInt16BE(at + 7), jpeg.readUInt16BE(at + 5)];
    }
    throw new Error('not a JPEG');
}

/** Two corners and the middle of a picture of `/tall`'s 80 by 40 target. */
async function targetColors(page: ServerBrowserTab, dataUrl: string): Promise<string[]> {
    const { result } = await page.cdp('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `(async () => {
        const image = await createImageBitmap(await (await fetch(${JSON.stringify(dataUrl)})).blob());
        const canvas = new OffscreenCanvas(image.width, image.height).getContext('2d');
        canvas.drawImage(image, 0, 0);
        return [[0, 0], [79, 39], [40, 20]].map(([x, y]) => [...canvas.getImageData(x, y, 1, 1).data].join());
    })()` }) as { result: { value: string[] } };
    return result.value;
}

class Viewer {
    tabs: BrowserStreamTab[] | undefined;
    comments?: boolean;
    errors: string[] = [];
    pins: (BrowserPinsReport | undefined)[] = [];
    annotation: ({ requestId: string } & Extract<BrowserStreamServerMessage, { type: 'annotation' }>['event'])[] = [];
    frames: { seq: number; jpeg: Buffer }[] = [];
    closed?: number;
    private readonly socket: WebSocket;
    constructor(url: string, processId = 'p', private readonly draws = true) {
        this.socket = new WebSocket(`${url}/ws/browser?workspaceId=ws&processId=${processId}`);
        this.socket.on('close', code => { this.closed = code; });
        this.socket.on('error', () => {});
        this.socket.on('message', (data: Buffer, binary) => {
            if (binary) {
                this.frames.push({ seq: data[0], jpeg: data.subarray(1) });
                if (this.draws) this.send({ type: 'drawn' });
                return;
            }
            const message = JSON.parse(String(data)) as BrowserStreamServerMessage;
            if (message.type === 'tabs') { this.tabs = message.tabs; this.comments = message.comments; }
            else if (message.type === 'error') this.errors.push(message.message);
            else if (message.type === 'pins') this.pins.push(message.report);
            else this.annotation.push({ requestId: message.requestId, ...message.event });
        });
    }
    send(message: BrowserStreamClientMessage | null): void { this.socket.send(JSON.stringify(message)); }
    close(): void { this.socket.close(); }
}

/** How many frames a 400 by 300 page watched at scale 2 has sent once its last one is sharp and a second old. */
async function stillFrames(viewer: Viewer): Promise<number> {
    let count = -1;
    while (count !== viewer.frames.length || jpegSize(viewer.frames.at(-1)!.jpeg)[0] !== 800) {
        count = viewer.frames.length;
        await new Promise(resolve => setTimeout(resolve, 1000));
    }
    return count;
}

describe('BrowserStreamServer', () => {
    let pages: http.Server;
    let streams: http.Server;
    let base: string;
    let url: string;
    let browser: ServerBrowser;
    let stream: BrowserStreamServer;
    let enabled: boolean;
    const listen = (server: http.Server) => new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));

    beforeEach(async () => {
        enabled = true;
        pages = http.createServer((request, response) => {
            response.setHeader('Content-Type', 'text/html');
            response.end(request.url === '/tall' ? '<title>Tall</title><style>body{margin:0;height:3000px} div{position:absolute;top:1200px;left:50px;width:80px;height:40px;background:#00c800}</style><div id="target" onclick="document.title=\'Clicked\'"></div>'
                : request.url === '/second' ? '<title>Second</title><h1>Second</h1>' : `<title>Home</title>
                <style>body{margin:0} button,input{position:absolute;left:0;width:100px;height:40px} button{top:0} input{top:50px} a{position:absolute;top:100px;height:40px}</style>
                <button onclick="document.title='Clicked'">Click</button>
                <input oninput="document.title='Typed '+this.value">
                <a href="/second" target="_blank">Popup</a>`);
        });
        base = `http://localhost:${await listen(pages)}`;
        browser = new ServerBrowser({ args: ['--no-sandbox'] });
        stream = new BrowserStreamServer(store, browser, () => enabled);
        streams = http.createServer().on('upgrade', (request, socket, head) => stream.handleUpgrade(request, socket, head));
        url = `ws://127.0.0.1:${await listen(streams)}`;
    });
    afterEach(async () => {
        stream.closeAll();
        await browser.stop();
        pages.close();
        streams.close();
    });

    it('turns viewers away while the browser is off and when it is turned off', async () => {
        const viewer = new Viewer(url);
        await eventually(() => expect(viewer.tabs).toEqual([]));
        enabled = false;
        stream.syncEnabled();
        await eventually(() => expect(viewer.closed).toBe(BROWSER_STREAM_OFF));
        const late = new Viewer(url);
        await eventually(() => expect(late.closed).toBe(BROWSER_STREAM_OFF));
    });

    it('refuses an unknown chat and never starts Chromium for watching', async () => {
        const stranger = new Viewer(url, 'nobody');
        await eventually(() => expect(stranger.closed).toBe(4001));
        const viewer = new Viewer(url);
        await eventually(() => expect(viewer.tabs).toEqual([]));
        expect(browser.running).toBe(false);
    });

    it('keeps the viewer connected after null, stale input, and handled page failures', async () => {
        const viewer = new Viewer(url);
        await eventually(() => expect(viewer.tabs).toEqual([]));
        const open = vi.spyOn(browser, 'openTab').mockRejectedValue(new Error('Page failed to load'));
        viewer.send(null);
        viewer.send({ type: 'input', tab: 'closed', input: { kind: 'text', text: 'x' } });
        viewer.send({ type: 'watch', tab: 'closed', seq: 1, width: 400, height: 300, scale: 1 });
        viewer.send({ type: 'open', tab: 'first', url: base });
        await eventually(() => expect(viewer.errors).toEqual(['Page failed to load']));
        viewer.send({ type: 'open', tab: 'second', url: base });
        await eventually(() => expect(viewer.errors).toHaveLength(2));
        expect(open).toHaveBeenCalledTimes(2);
        expect(viewer.closed).toBeUndefined();
    });

    // Chromium is not installed on every test machine.
    describe.skipIf(!installedChromium())('with Chromium', () => {
        it('opens, shows and drives a page with mouse and keyboard', async () => {
            const viewer = new Viewer(url);
            await eventually(() => expect(viewer.tabs).toEqual([]));
            viewer.send({ type: 'open', tab: 'view-1', url: `${base}/` });
            await eventually(() => expect(viewer.tabs).toEqual([{ id: 'view-1', title: 'Home', url: `${base}/`, loading: false, canGoBack: false, canGoForward: false }]), CHROMIUM_START_MS);

            viewer.send({ type: 'watch', seq: 7, tab: 'view-1', width: 400, height: 300, scale: 2 });
            await eventually(() => expect(viewer.frames.map(frame => jpegSize(frame.jpeg))).toContainEqual([800, 600]));
            expect(viewer.frames.every(frame => frame.seq === 7)).toBe(true);
            expect(viewer.frames.map(frame => jpegSize(frame.jpeg))).toContainEqual([400, 300]);

            const click = (x: number, y: number) => {
                for (const event of ['move', 'down', 'up'] as const) {
                    viewer.send({ type: 'input', tab: 'view-1', input: { kind: 'mouse', event, x: x / 400, y: y / 300, button: event === 'move' ? 'none' : 'left', buttons: event === 'down' ? 1 : 0, clicks: event === 'move' ? 0 : 1 } });
                }
            };
            const key = (key: string, extra = {}) => {
                for (const event of ['down', 'up'] as const) viewer.send({ type: 'input', tab: 'view-1', input: { kind: 'key', event, key, code: '', keyCode: key.toUpperCase().charCodeAt(0), ...extra } });
            };
            click(50, 20);
            await eventually(() => expect(viewer.tabs![0].title).toBe('Clicked'));
            click(50, 70);
            key('h');
            viewer.send({ type: 'input', tab: 'view-1', input: { kind: 'text', text: 'éllo' } });
            await eventually(() => expect(viewer.tabs![0].title).toBe('Typed héllo'));
            key('a', { primary: true });
            key('x');
            await eventually(() => expect(viewer.tabs![0].title).toBe('Typed x'));

            // A focused, untouched page sends nothing more.
            const still = await stillFrames(viewer);
            await new Promise(resolve => setTimeout(resolve, 1200));
            expect(viewer.frames.length).toBe(still);

            // A window the page opens becomes a tab of its own.
            click(20, 110);
            await eventually(() => expect(viewer.tabs!.map(tab => tab.title)).toEqual(['Typed x', 'Second']));
            viewer.send({ type: 'navigate', tab: 'view-1', url: `${base}/second` });
            await eventually(() => expect(viewer.tabs![0]).toMatchObject({ title: 'Second', canGoBack: true }));
            viewer.send({ type: 'nav', tab: 'view-1', action: 'back' });
            await eventually(() => expect(viewer.tabs![0]).toMatchObject({ title: 'Home', canGoForward: true }));
            viewer.send({ type: 'navigate', tab: 'view-1', url: 'https://outside.invalid/' });
            await eventually(() => expect(viewer.errors.join()).toContain('opens only pages'));
            viewer.send({ type: 'close', tab: 'view-1' });
            await eventually(() => expect(viewer.tabs!.map(tab => tab.title)).toEqual(['Second']));
        }, 120_000);

        it('takes a comment picture while a sharp frame is taken', async () => {
            const viewer = new Viewer(url);
            await eventually(() => expect(viewer.comments).toBe(true));
            viewer.send({ type: 'open', tab: 'v', url: `${base}/tall` });
            await eventually(() => expect(viewer.tabs).toMatchObject([{ title: 'Tall', loading: false }]), CHROMIUM_START_MS);
            const page = browser.currentTabs('["ws","p"]')[0];
            await page.cdp('Runtime.evaluate', { expression: 'scrollTo(0, 1070)' });
            for (let i = 0; i < 5; i++) {
                const [image] = await Promise.all([
                    page.captureAnnotation({ x: 50, y: 130, width: 80, height: 40 }),
                    page.cdp('Page.captureScreenshot', { format: 'jpeg', clip: { x: 0, y: 0, ...page.size(), scale: 1 } }),
                ]);
                expect(await targetColors(page, image.dataUrl)).toEqual(Array(3).fill('0,200,0,255'));
            }
        }, 120_000);

        it('lets the user comment on the page, and shows saved comments as pins', async () => {
            const runtime = new ServerBrowserRuntime({ getEnabled: () => true, execute: vi.fn() }, browser, () => true);
            const viewer = new Viewer(url);
            await eventually(() => expect(viewer.comments).toBe(true));
            viewer.send({ type: 'open', tab: 'v', url: `${base}/tall` });
            await eventually(() => expect(viewer.tabs).toMatchObject([{ title: 'Tall', loading: false }]), CHROMIUM_START_MS);
            viewer.send({ type: 'watch', seq: 1, tab: 'v', width: 400, height: 300, scale: 2 });
            await eventually(() => expect(viewer.frames.length).toBeGreaterThan(0));
            const click = (x: number, y: number) => {
                for (const event of ['move', 'down', 'up'] as const) {
                    viewer.send({ type: 'input', tab: 'v', input: { kind: 'mouse', event, x: x / 400, y: y / 300, button: event === 'move' ? 'none' : 'left', buttons: event === 'down' ? 1 : 0, clicks: event === 'move' ? 0 : 1 } });
                }
            };
            // Drawing a saved comment's pin also scrolls to it.
            const target = { selector: '#target', shadowHosts: [], tag: 'div', text: '' };
            const pins = { pins: [{ id: 'c1', number: 4, state: 'open' as const, target }, { id: 'c2', number: 5, state: 'open' as const, target: { ...target, selector: '#missing', tag: 'nav', text: 'x' } }], reveal: 'c1' };
            viewer.send({ type: 'pins', tab: 'v', command: pins });
            await eventually(() => expect(viewer.pins).toEqual([{ gone: ['c2'], clicked: [] }]));

            viewer.send({ type: 'annotate', tab: 'v', requestId: 'r1', action: 'start' });
            await eventually(() => expect(viewer.annotation).toEqual([{ requestId: 'r1', type: 'started', active: true }]));
            await expect(runtime.execute('ws', 'p', { action: 'screenshot' }, browser.currentTabs('["ws","p"]')[0].id)).rejects.toThrow('The user is commenting on this page');
            // The target sits in the middle of the page now; its pin does not take the click.
            click(90, 150);
            const events = () => viewer.annotation.flatMap(event => (event.type === 'events' ? event.events : []));
            await eventually(() => expect(events()).toMatchObject([{ type: 'selection', kind: 'element', element: { id: 'target' }, image: { width: 80, height: 40 } }]));
            const { image } = events()[0] as { image: { dataUrl: string } };
            const page = browser.currentTabs('["ws","p"]')[0];
            expect(await targetColors(page, image.dataUrl)).toEqual(Array(3).fill('0,200,0,255'));
            viewer.send({ type: 'input', tab: 'v', input: { kind: 'text', text: 'Make it blue' } });
            for (const [key, code, keyCode] of [['Tab', 'Tab', 9], ['Enter', 'Enter', 13]] as const) {
                for (const event of ['down', 'up'] as const) viewer.send({ type: 'input', tab: 'v', input: { kind: 'key', event, key, code, keyCode } });
            }
            await eventually(() => expect(events()[1]).toMatchObject({ type: 'comment', id: '1', comment: 'Make it blue', selection: { immediate: false } }));
            viewer.send({ type: 'annotate', tab: 'v', requestId: 'r1', action: 'remove', id: '1' });
            await eventually(() => expect(events()[2]).toEqual({ type: 'delete', id: '1' }));
            viewer.send({ type: 'annotate', tab: 'v', requestId: 'r1', action: 'stop' });
            await eventually(() => expect(viewer.annotation.at(-1)).toEqual({ requestId: 'r1', type: 'ended', reason: 'stop' }));
            expect(viewer.tabs![0].title).toBe('Tall');

            // Redrawing the same pins sends no new pictures.
            const still = await stillFrames(viewer);
            for (let i = 0; i < 4; i++) {
                viewer.send({ type: 'pins', tab: 'v', command: { pins: pins.pins } });
                await new Promise(resolve => setTimeout(resolve, 250));
            }
            expect(viewer.frames.length).toBe(still);

            // A viewer with its own editor only gets the selection; leaving ends the mode.
            viewer.send({ type: 'annotate', tab: 'v', requestId: 'r2', action: 'start', pick: true });
            await eventually(() => expect(viewer.annotation.at(-1)).toEqual({ requestId: 'r2', type: 'started', active: true }));
            // It can still scroll to what it wants to pick.
            const scrollY = async () => (await page.cdp('Runtime.evaluate', { returnByValue: true, expression: 'scrollY' }) as { result: { value: number } }).result.value;
            const top = await scrollY() + 10;
            viewer.send({ type: 'input', tab: 'v', input: { kind: 'wheel', x: 0.2, y: 0.5, deltaX: 0, deltaY: 10 } });
            await eventually(async () => expect(await scrollY()).toBe(top));
            click(90, 150);
            await eventually(() => expect(events().at(-1)).toMatchObject({ type: 'selection', scroll: { x: 0, y: top }, image: { width: 80 } }));
            viewer.close();
            await eventually(() => expect(browser.currentTabs('["ws","p"]')[0].commenting).toBe(false));
        }, 120_000);

        it('shares pages with the agent, keeps chats apart and keeps pages when a viewer leaves', async () => {
            const runtime = new ServerBrowserRuntime({ getEnabled: () => true, execute: vi.fn() }, browser, () => true);
            const viewer = new Viewer(url);
            const other = new Viewer(url, 'q');
            await eventually(() => expect(viewer.tabs && other.tabs).toEqual([]));
            const { tab } = await runtime.execute('ws', 'p', { action: 'open', url: `${base}/` });
            await eventually(() => expect(viewer.tabs).toMatchObject([{ id: tab, title: 'Home' }]));
            viewer.send({ type: 'open', tab: 'mine', url: `${base}/second` });
            await eventually(() => expect(viewer.tabs!.map(entry => entry.title)).toEqual(['Home', 'Second']));
            const { tabs } = await runtime.execute('ws', 'p', { action: 'tabs' });
            expect(tabs!.map(entry => entry.title)).toEqual(['Home', 'Second']);
            viewer.close();
            const again = new Viewer(url);
            await eventually(() => expect(again.tabs).toMatchObject([{ id: tab }, { id: 'mine', title: 'Second' }]));
            // Asking again for the same view, as after a reconnect, does not open it twice.
            again.send({ type: 'open', tab: 'mine', url: `${base}/second` });
            await new Promise(resolve => setTimeout(resolve, 300));
            expect(browser.currentTabs('["ws","p"]')).toHaveLength(2);
            expect(other.tabs).toEqual([]);
            await browser.closeChat('["ws","p"]');
            await eventually(() => expect(again.tabs).toEqual([]));
        }, 120_000);
    });
});
