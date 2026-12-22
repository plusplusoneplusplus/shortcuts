import { shell } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NATIVE_FIRST_DRAW_MS, NATIVE_HAS_DRAWN, NativeBrowserHost } from '../src/native-browser-host';
import { BrowserHostError, type BrowserEventSink, type BrowserHostedView } from '../src/browser-host-contract';
import { BrowserHostManager } from '../src/browser-host-manager';
import { BrowserHistoryStore } from '../src/browser-history';
import { BrowserControlPage } from '@plusplusoneplusplus/coc/browser-control';
import { BrowserDownloadStore } from '../src/browser-downloads';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { captureWebView2Annotation } from '../src/webview2-annotation-capture';

vi.mock('../src/webview2-annotation-capture', () => ({ captureWebView2Annotation: vi.fn() }));

const mocks = vi.hoisted(() => ({
    request: vi.fn().mockResolvedValue(undefined),
    running: true,
    rejectView: vi.fn(),
    dispose: vi.fn().mockResolvedValue(undefined),
    onFailure: vi.fn<(error: BrowserHostError) => void>(),
    window: {
        isDestroyed: () => false,
        isFullScreen: () => false,
        isVisible: () => true,
        isMinimized: () => false,
        getNativeWindowHandle: () => Buffer.alloc(8),
        getContentBounds: () => mocks.contentBounds,
        setFullScreen: vi.fn(),
        show: vi.fn(),
        focus: vi.fn(),
        on: vi.fn(),
        removeListener: vi.fn(),
    },
    owner: { focus: vi.fn() },
    contentBounds: { x: 100, y: 200, width: 640, height: 480 },
    dipToScreenPoint: vi.fn(({ x, y }: { x: number; y: number }) => ({ x, y })),
    onEvent: vi.fn<(message: Record<string, unknown>) => void>(),
}));

vi.mock('electron', () => ({
    BrowserWindow: { fromWebContents: () => ({ ...mocks.window, webContents: mocks.owner }) },
    screen: { dipToScreenPoint: mocks.dipToScreenPoint },
    webContents: { fromId: () => mocks.owner },
    shell: { openExternal: vi.fn() },
}));

vi.mock('../src/native-browser-process', async importOriginal => ({
    ...await importOriginal<typeof import('../src/native-browser-process')>(),
    NativeHelperProcess: class {
        constructor(_name: string, _binary: () => string, _profile: string, onEvent: (message: Record<string, unknown>) => void, onFailure: (error: BrowserHostError) => void) {
            mocks.onEvent.mockImplementation(onEvent);
            mocks.onFailure.mockImplementation(onFailure);
        }
        get running() { return mocks.running; }
        request = mocks.request;
        rejectView = mocks.rejectView;
        dispose = mocks.dispose;
    },
}));

const sink: BrowserEventSink = { state: vi.fn(), newTab: vi.fn(), download: vi.fn(), closeRequested: vi.fn(), openMenuRequested: vi.fn(), focusAddressRequested: vi.fn(), reopenClosedRequested: vi.fn() };
const bounds = { x: 10, y: 20, width: 300, height: 200 };

describe('WebView2 document-bound annotation capture', () => {
    beforeEach(() => {
        vi.clearAllMocks(); mocks.request.mockReset().mockResolvedValue(undefined); mocks.running = true;
        vi.mocked(captureWebView2Annotation).mockImplementation(async capture => {
            await capture();
            return { dataUrl: 'data:image/png;base64,cG5n', width: 30, height: 40 };
        });
    });
    async function opened() {
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'workspace', url: 'https://fixture.test/' }, sink);
        await view.setBounds(bounds);
        const state = { url: 'https://fixture.test/', title: 'Fixture', canGoBack: false, canGoForward: false, loading: false };
        mocks.onEvent({ event: 'state', viewId: '7:tab:1', state });
        return { host, view, state };
    }
    const rect = { x: 10, y: 20, width: 30, height: 40 };
    const viewport = { width: 800, height: 600, devicePixelRatio: 2 };

    it('binds CapturePreview to the exact native root and uses the shared crop', async () => {
        const h = await opened();
        mocks.request.mockResolvedValueOnce({ value: 2 }).mockResolvedValueOnce('native preview');
        expect(await h.view.captureAnnotation!(rect, { ...viewport, devicePixelRatio: 1 })).toMatchObject({ width: 30, height: 40 });
        expect(mocks.request).toHaveBeenLastCalledWith('capture-annotation', { viewId: '7:tab:1' });
        expect(captureWebView2Annotation).toHaveBeenCalledWith(expect.any(Function), rect, viewport);
        await h.host.dispose();
    });

    it.each(['loading', 'hidden', 'closed', 'crashed'])('refuses %s views before capture dispatch', async reason => {
        const h = await opened();
        if (reason === 'loading') mocks.onEvent({ event: 'state', viewId: '7:tab:1', state: { ...h.state, loading: true } });
        if (reason === 'hidden') await h.view.setBounds(null);
        if (reason === 'closed') await h.view.close();
        if (reason === 'crashed') mocks.onEvent({ event: 'state', viewId: '7:tab:1', state: { ...h.state, error: 'Crash', errorCode: 'runtime-crashed' } });
        mocks.request.mockClear();
        await expect(h.view.captureAnnotation!(rect, viewport)).rejects.toThrow();
        expect(mocks.request).not.toHaveBeenCalled();
        await h.host.dispose();
    });

    it.each(['navigation', 'same-document URL', 'zoom', 'hidden', 'closed', 'crashed'])('rejects late %s captures', async reason => {
        const h = await opened();
        let release!: (result: unknown) => void;
        mocks.request.mockResolvedValueOnce({ value: 2 }).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        const capture = h.view.captureAnnotation!(rect, viewport);
        const rejected = expect(capture).rejects.toThrow();
        await vi.waitFor(() => expect(release).toBeTypeOf('function'));
        if (reason === 'navigation') mocks.onEvent({ event: 'document-starting', viewId: '7:tab:1' });
        if (reason === 'same-document URL') mocks.onEvent({ event: 'state', viewId: '7:tab:1', state: { ...h.state, url: 'https://fixture.test/#next' } });
        if (reason === 'zoom') await h.view.setPageZoom!(125);
        if (reason === 'hidden') await h.view.setBounds(null);
        if (reason === 'closed') await h.view.close();
        if (reason === 'crashed') mocks.onEvent({ event: 'state', viewId: '7:tab:1', state: { ...h.state, error: 'Crash', errorCode: 'runtime-crashed' } });
        release('native preview');
        await rejected;
        await h.host.dispose();
    });

    it('keeps popup capture unavailable', async () => {
        const h = await opened();
        const popup = vi.fn();
        const root = await h.host.create({ ownerId: 7, viewId: 'other', sessionKey: 'workspace', url: 'https://fixture.test/' },
            { ...sink, controlPopoutOpened: popup });
        mocks.onEvent({ event: 'popup-opened', viewId: '7:other:2:popup:1', rootId: '7:other:2', url: 'https://fixture.test/' });
        expect(popup.mock.calls[0][1].captureAnnotation).toBeUndefined();
        await root.close();
        await h.host.dispose();
    });
});

describe('WebView2 ClickOnce transport', () => {
    beforeEach(() => { vi.clearAllMocks(); mocks.request.mockReset().mockResolvedValue(undefined); });
    it('passes opt-in explicitly and binds launch requests to a live exact native source', async () => {
        const application = vi.fn();
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'workspace', url: 'https://fixture.test/', clickOnceEnabled: true }, { ...sink, application });
        expect(mocks.request).toHaveBeenCalledWith('open', expect.objectContaining({ clickOnceEnabled: true }));
        const url = 'https://fixture.test/app.application?value=synthetic%2Fvalue';
        for (const kind of ['navigation', 'new-window', 'download']) {
            mocks.onEvent({ event: 'application', viewId: '7:tab:1', kind, url });
            expect(application).toHaveBeenLastCalledWith({ kind, url }, expect.any(Function));
        }
        const current = application.mock.calls.at(-1)![1];
        expect(current()).toBe(true);
        mocks.onEvent({ event: 'document-starting', viewId: '7:tab:1' });
        expect(current()).toBe(false);
        mocks.onEvent({ event: 'application', viewId: '7:tab:1', kind: 'download',
            url: 'https://fixture.test/deploy?value=original', deploymentUrl: url, mimeType: 'application/x-ms-application' });
        expect(application).toHaveBeenLastCalledWith({ kind: 'download', url: 'https://fixture.test/deploy?value=original', deploymentUrl: url, mimeType: 'application/x-ms-application' }, expect.any(Function));
        const beforeNavigate = application.mock.calls.at(-1)![1];
        await view.navigate('https://fixture.test/next');
        expect(beforeNavigate()).toBe(false);
        mocks.onEvent({ event: 'application', viewId: '7:tab:1', kind: 'navigation', url });
        const beforeClose = application.mock.calls.at(-1)![1];
        await view.close();
        expect(beforeClose()).toBe(false);
        mocks.onEvent({ event: 'application', viewId: '7:tab:1', kind: 'navigation', url });
        expect(application).toHaveBeenCalledTimes(5);
        await host.dispose();
    });
    it('rejects disabled, foreign, malformed and non-deployment requests', async () => {
        const application = vi.fn();
        const host = new NativeBrowserHost('webview2', 'profile');
        await host.create({ ownerId: 7, viewId: 'off', sessionKey: 'workspace', url: 'https://fixture.test/' }, { ...sink, application });
        await host.create({ ownerId: 8, viewId: 'on', sessionKey: 'other', url: 'https://fixture.test/', clickOnceEnabled: true }, { ...sink, application });
        for (const message of [
            { viewId: '7:off:1', kind: 'navigation', url: 'https://fixture.test/app.application' },
            { viewId: 'foreign', kind: 'navigation', url: 'https://fixture.test/app.application' },
            { viewId: '8:on:2', kind: 'navigation', url: 'file:///app.application' },
            { viewId: '8:on:2', kind: 'navigation', url: 'https://fixture.test/report.pdf' },
            { viewId: '8:on:2', kind: 'execute', url: 'https://fixture.test/app.application' },
            { viewId: '8:on:2', kind: { toString: 'invalid' }, url: 'https://fixture.test/app.application' },
            { viewId: '8:on:2', kind: 'download', url: 'https://fixture.test/deploy', mimeType: {} },
        ]) mocks.onEvent({ event: 'application', ...message });
        expect(application).not.toHaveBeenCalled();
        await host.dispose();
    });
});

describe('WebView2 explicit focus', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.request.mockReset().mockResolvedValue(undefined);
        mocks.dispose.mockReset().mockResolvedValue(undefined);
        mocks.running = true;
    });

    async function opened() {
        const host = new NativeBrowserHost('webview2', 'profile');
        const root = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'workspace', url: 'https://fixture.test/' }, sink);
        return { host, root };
    }

    it('activates the owner before transferring focus to the embedded WebView', async () => {
        const h = await opened();
        const order: string[] = [];
        mocks.window.show.mockImplementationOnce(() => { order.push('show'); });
        mocks.window.focus.mockImplementationOnce(() => { order.push('window-focus'); });
        mocks.request.mockImplementationOnce(async () => { order.push('webview-focus'); });
        try {
            await h.root.focus();
            expect(order).toEqual(['show', 'window-focus', 'webview-focus']);
            expect(mocks.request).toHaveBeenLastCalledWith('focus', { viewId: '7:tab:1' });
        } finally {
            await h.host.dispose();
        }
    });

    it('rejects focus on a closed view without activating its owner', async () => {
        const h = await opened();
        try {
            await h.root.close();
            mocks.request.mockClear();
            await expect(h.root.focus()).rejects.toThrow('Browser tab is closed');
            expect(mocks.window.show).not.toHaveBeenCalled();
            expect(mocks.window.focus).not.toHaveBeenCalled();
            expect(mocks.request).not.toHaveBeenCalled();
        } finally {
            await h.host.dispose();
        }
    });

});

describe('WebView2 owner-scoped native popups', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.request.mockReset().mockResolvedValue(undefined);
        mocks.dispose.mockReset().mockResolvedValue(undefined);
        mocks.running = true;
    });

    async function opened() {
        const popups = new Map<string, BrowserHostedView>();
        const sink: BrowserEventSink = {
            state: vi.fn(), newTab: vi.fn(), download: vi.fn(), closeRequested: vi.fn(), openMenuRequested: vi.fn(),
            controlPopoutOpened: vi.fn((id, popup) => popups.set(id, popup)),
            controlPopoutClosed: vi.fn(id => popups.delete(id)), controlFocused: vi.fn(),
            controlStopRequested: vi.fn(),
        };
        const host = new NativeBrowserHost('webview2', 'profile');
        const root = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'workspace', url: 'https://fixture.test/' }, sink);
        const event = (suffix: number, url = 'https://fixture.test/popup') =>
            mocks.onEvent({ event: 'popup-opened', viewId: `7:tab:1:popup:${suffix}`, rootId: '7:tab:1', url });
        event(1);
        const [id, popup] = [...popups][0];
        return { host, root, sink, popups, id, popup, event };
    }

    it.each(['jpeg', 'png'] as const)('asks the helper for the same %s screenshot for roots and popups', async format => {
        const h = await opened();
        for (const [view, viewId] of [[h.root, '7:tab:1'], [h.popup, '7:tab:1:popup:1']] as const) {
            mocks.request.mockReset().mockImplementation(async (op, { expression }: { expression?: string }) => {
                if (op === 'pixel-ratio') return { value: 1 };
                if (op === 'screenshot') return { data: 'fixture==' };
                if (expression?.includes('visualViewport')) return { value: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0 } };
                // The page's own state, then no comment pins to hide.
                return { value: expression?.includes('valueJson') ? { valueJson: '1', valueTruncated: false } : false };
            });
            const page = new BrowserControlPage(view.control!);
            expect(await page.screenshot(undefined, format)).toEqual({
                data: 'fixture==', mimeType: format === 'png' ? 'image/png' : 'image/jpeg',
            });
            expect(mocks.request).toHaveBeenLastCalledWith('screenshot', {
                viewId, format, rect: { x: 0, y: 0, width: 800, height: 600 }, scale: 1, ...(format === 'jpeg' ? { quality: 75 } : {}),
            });
        }
        await h.host.dispose();
    });

    it('uses an explicit native-only activity command and forwards Stop with its public owner-bound popup id', async () => {
        const h = await opened();
        await h.popup.setControlActivity!('turn');
        expect(mocks.request).toHaveBeenLastCalledWith('control-activity', { viewId: '7:tab:1:popup:1', turnId: 'turn' });
        mocks.onEvent({ event: 'control-stop', viewId: '7:tab:1:popup:1', turnId: 'turn' });
        expect(h.sink.controlStopRequested).toHaveBeenCalledExactlyOnceWith(h.id, 'turn');
        await h.popup.setControlActivity!(null);
        expect(mocks.request).toHaveBeenLastCalledWith('control-activity', { viewId: '7:tab:1:popup:1', turnId: null });
        mocks.request.mockClear();
        await h.root.setControlActivity!('turn');
        expect(mocks.request).not.toHaveBeenCalled();
        await h.popup.close();
        mocks.onEvent({ event: 'control-stop', viewId: '7:tab:1:popup:1', turnId: 'turn' });
        expect(h.sink.controlStopRequested).toHaveBeenCalledOnce();
        await h.host.dispose();
    });

    it('registers correlated native popups and routes control, zoom, navigation and focus to their own handle', async () => {
        const h = await opened();
        expect(h.id).toMatch(/^browser-popout-/);
        mocks.onEvent({ event: 'state', viewId: '7:tab:1:popup:1', state: {
            url: 'https://fixture.test/redirect', title: 'Popup', canGoBack: true, canGoForward: false, loading: false,
        } });
        expect(h.popup.snapshot()).toMatchObject({ viewId: h.id, url: 'https://fixture.test/redirect', title: 'Popup', engine: 'webview2' });
        expect(h.root.snapshot()).toMatchObject({ title: '', url: 'https://fixture.test/' });
        expect(h.sink.state).not.toHaveBeenCalled();
        mocks.request.mockResolvedValueOnce({ value: 42 });
        await expect(h.popup.control!.evaluate('42')).resolves.toEqual({ value: 42 });
        expect(mocks.request).toHaveBeenLastCalledWith('evaluate', { viewId: '7:tab:1:popup:1', expression: '42', world: 'page' });
        await h.popup.focus();
        expect(mocks.request).toHaveBeenLastCalledWith('focus', { viewId: '7:tab:1:popup:1' });
        await h.popup.navigate('https://fixture.test/next');
        expect(mocks.request).toHaveBeenLastCalledWith('navigate', { viewId: '7:tab:1:popup:1', url: 'https://fixture.test/next' });
        await h.popup.nav('back');
        expect(mocks.request).toHaveBeenLastCalledWith('nav', { viewId: '7:tab:1:popup:1', action: 'back' });
        await h.popup.setPageZoom!(150);
        expect(mocks.request).toHaveBeenLastCalledWith('page-zoom', { viewId: '7:tab:1:popup:1', pageZoomPercent: 150 });
        mocks.request.mockClear();
        await h.popup.setBounds(null);
        expect(mocks.request).not.toHaveBeenCalled();
        mocks.onEvent({ event: 'control-focused', viewId: '7:tab:1:popup:1' });
        expect(h.sink.controlFocused).toHaveBeenCalledOnce();
        await h.host.dispose();
    });

    it('ignores duplicate, foreign, invalid and late opener events; permits blank authentication popups', async () => {
        const h = await opened();
        h.event(1);
        for (const message of [
            { viewId: '8:tab:1:popup:2', rootId: '7:tab:1', url: 'https://fixture.test/' },
            { viewId: '7:tab:1:popup:2', rootId: '8:tab:1', url: 'https://fixture.test/' },
            { viewId: '7:tab:1:popup:2', rootId: '7:tab:1', url: 'file:///preview.html' },
            { viewId: '7:tab:1:popup:wrong', rootId: '7:tab:1', url: 'https://fixture.test/' },
        ]) mocks.onEvent({ event: 'popup-opened', ...message });
        expect(h.popups.size).toBe(1);
        h.event(2, 'about:blank');
        expect(h.popups.size).toBe(2);
        await h.root.close();
        h.event(3);
        expect(h.popups.size).toBe(0);
        expect(h.sink.controlPopoutOpened).toHaveBeenCalledTimes(2);
        await h.host.dispose();
    });

    it.each(['popup-closed', 'crash'])('retires only the affected popup on %s and ignores late state', async outcome => {
        const h = await opened();
        h.event(2);
        if (outcome === 'crash') {
            mocks.onEvent({ event: 'state', viewId: '7:tab:1:popup:1', state: {
                url: 'https://fixture.test/popup', title: '', canGoBack: false, canGoForward: false, loading: false,
                errorCode: 'runtime-crashed', error: 'Popup crashed',
            } });
        } else mocks.onEvent({ event: 'popup-closed', viewId: '7:tab:1:popup:1', rootId: '7:tab:1' });
        expect(h.sink.controlPopoutClosed).toHaveBeenCalledExactlyOnceWith(h.id);
        expect(mocks.rejectView).toHaveBeenCalledWith('7:tab:1:popup:1');
        await expect(h.popup.control!.evaluate('1')).rejects.toThrow('closed');
        await expect(h.root.control!.evaluate('1')).resolves.toEqual({ value: null });
        expect(h.popups.size).toBe(1);
        mocks.onEvent({ event: 'popup-closed', viewId: '7:tab:1:popup:1' });
        mocks.onEvent({ event: 'control-focused', viewId: '7:tab:1:popup:1' });
        expect(h.sink.controlPopoutClosed).toHaveBeenCalledTimes(1);
        expect(h.sink.controlFocused).not.toHaveBeenCalled();
        await h.host.dispose();
    });

    it('closes an individual popup without closing its root or siblings', async () => {
        const h = await opened();
        h.event(2);
        await h.popup.close();
        expect(mocks.request).toHaveBeenLastCalledWith('close', { viewId: '7:tab:1:popup:1' });
        expect(h.popups.size).toBe(1);
        await expect(h.root.control!.evaluate('1')).resolves.toEqual({ value: null });
        await h.host.dispose();
    });

    it.each(['close', 'root-crash', 'helper-crash', 'dispose', 'failed-dispose'])('cleans popup handles and owner listeners on %s', async outcome => {
        const h = await opened();
        h.event(2);
        if (outcome === 'close') await h.root.close();
        else if (outcome === 'root-crash') mocks.onEvent({ event: 'state', viewId: '7:tab:1', state: {
            url: 'https://fixture.test/', title: '', loading: false, canGoBack: false, canGoForward: false,
            errorCode: 'runtime-crashed', error: 'Root crashed',
        } });
        else if (outcome === 'helper-crash') mocks.onFailure(new BrowserHostError('runtime-crashed', 'Helper crashed'));
        else if (outcome === 'failed-dispose') {
            mocks.dispose.mockRejectedValueOnce(new Error('Shutdown failed'));
            await expect(h.host.dispose()).rejects.toThrow('Shutdown failed');
        } else await h.host.dispose();
        expect(h.popups.size).toBe(0);
        expect(h.sink.controlPopoutClosed).toHaveBeenCalledTimes(2);
        await expect(h.popup.control!.evaluate('1')).rejects.toThrow('closed');
        if (outcome === 'root-crash' || outcome === 'helper-crash') {
            h.event(3);
            expect(h.popups.size).toBe(0);
            expect(h.sink.controlPopoutOpened).toHaveBeenCalledTimes(2);
        }
        if (outcome !== 'helper-crash' && outcome !== 'root-crash') {
            expect(mocks.window.removeListener).toHaveBeenCalledWith('move', expect.any(Function));
            expect(mocks.window.removeListener).toHaveBeenCalledWith('resize', expect.any(Function));
        } else expect(h.sink.state).toHaveBeenCalledWith(expect.objectContaining({ errorCode: 'runtime-crashed' }));
        await h.host.dispose();
    });

    it('makes actual WebView2 popup handles discoverable and controllable only in the owning manager workspace', async () => {
        const host = new NativeBrowserHost('webview2', 'profile');
        const manager = new BrowserHostManager({
            history: { recordVisit: async () => true, updateTitle: async () => true, flush: async () => {}, clearEngine: async () => true },
            hosts: { webview2: host, electron: { ...host, engine: 'electron', availability: async () => ({ engine: 'electron', available: true }), create: vi.fn(), clearData: vi.fn(), dispose: vi.fn() } },
            fileHost: { create: vi.fn(), dispose: vi.fn() },
            getDefault: () => 'webview2', saveDefault: () => {}, getPageZoom: () => 100, savePageZoom: () => {}, send: vi.fn(), changed: vi.fn(),
        });
        vi.spyOn(host, 'availability').mockResolvedValue({ engine: 'webview2', available: true });
        manager.bindControlScope(7, 'workspace', 'workspace');
        manager.bindControlScope(8, 'other', 'other');
        expect(await manager.open(7, 'tab', 'https://fixture.test/', 'workspace')).toMatchObject({ ok: true });
        mocks.onEvent({ event: 'popup-opened', viewId: '7:tab:1:popup:1', rootId: '7:tab:1', url: 'https://fixture.test/popup' });
        mocks.onEvent({ event: 'state', viewId: '7:tab:1:popup:1', state: {
            url: 'https://fixture.test/popup', title: 'Popup', canGoBack: false, canGoForward: false, loading: false,
        } });
        const run = (ownerId: number, workspaceId: string, command: { action: 'tabs' } | { action: 'select'; tab: string }) =>
            manager.executeControl(ownerId, { id: 'r', processId: 'p', workspaceId, command });
        const tabs = (await run(7, 'workspace', { action: 'tabs' })).tabs!;
        const popup = tabs.find(tab => tab.title === 'Popup')!;
        expect(popup.id).toMatch(/^t7:browser-popout-/);
        expect((await run(8, 'other', { action: 'tabs' })).tabs).toEqual([]);
        await expect(run(8, 'other', { action: 'select', tab: popup.id })).rejects.toThrow('not found');
        mocks.request.mockImplementation(async op => op === 'evaluate' ? {
            value: { title: 'Popup', url: 'https://fixture.test/popup', elements: [], nextRef: 1 },
        } : undefined);
        expect((await run(7, 'workspace', { action: 'select', tab: popup.id })).tab).toBe(popup.id);
        expect(mocks.request).toHaveBeenCalledWith('focus', { viewId: '7:tab:1:popup:1' });
        const waiting = manager.executeControl(7, { id: 'wait', processId: 'p', workspaceId: 'workspace', selectedTab: popup.id, command: { action: 'wait', ms: 30_000 } });
        mocks.onEvent({ event: 'popup-closed', viewId: '7:tab:1:popup:1' });
        await expect(waiting).rejects.toThrow('popout closed');
        expect((await run(7, 'workspace', { action: 'tabs' })).tabs).toHaveLength(1);
        await manager.dispose();
    });
});

describe('WebView2 controlled document readiness', () => {
    it('keeps open pending after native acknowledgement until the redirected document completes', async () => {
        const host = new NativeBrowserHost('webview2', 'profile');
        vi.spyOn(host, 'availability').mockResolvedValue({ engine: 'webview2', available: true });
        const manager = new BrowserHostManager({
            history: { recordVisit: async () => true, updateTitle: async () => true, flush: async () => {}, clearEngine: async () => true },
            hosts: { webview2: host, electron: { ...host, engine: 'electron', create: vi.fn(), dispose: vi.fn() } },
            fileHost: { create: vi.fn(), dispose: vi.fn() },
            getDefault: () => 'webview2', saveDefault: () => {}, getPageZoom: () => 100, savePageZoom: () => {}, send: vi.fn(), changed: vi.fn(),
        });
        manager.bindControlScope(7, 'workspace', 'workspace');
        let nativeId = '';
        let pollObserved!: () => void;
        const polling = new Promise<void>(resolve => { pollObserved = resolve; });
        const create = host.create.bind(host);
        vi.spyOn(host, 'create').mockImplementation(async (...args) => {
            const view = await create(...args);
            const snapshot = view.snapshot.bind(view);
            let controlReadyChecked = false;
            view.waitForControlReady = async () => { controlReadyChecked = true; };
            view.snapshot = () => {
                const state = snapshot();
                if (controlReadyChecked && state.loading) pollObserved();
                return state;
            };
            return view;
        });
        const state = (loading: boolean, url: string, title = '') => mocks.onEvent({
            event: 'state', viewId: nativeId, state: { url, title, loading, canGoBack: false, canGoForward: false },
        });
        mocks.request.mockReset().mockImplementation(async (op, payload) => {
            if (op === 'open') {
                nativeId = payload.viewId;
                // Native acknowledgement precedes NavigationStarting. The initial
                // blank document must remain loading throughout that interval.
                state(true, 'about:blank');
            }
            if (op === 'evaluate') return { value: {
                title: 'Workflow fixture', url: 'https://fixture.test/destination', elements: [], nextRef: 1,
            } };
        });
        try {
            const opened = manager.executeControl(7, {
                id: 'open', processId: 'conversation', workspaceId: 'workspace',
                command: { action: 'open', url: 'https://fixture.test/start' },
            });
            await polling;
            expect(mocks.request.mock.calls.some(([op]) => op === 'evaluate')).toBe(false);
            const redirectPolling = new Promise<void>(resolve => { pollObserved = resolve; });
            state(true, 'https://fixture.test/destination'); // Redirect is still loading.
            await redirectPolling;
            expect(mocks.request.mock.calls.some(([op]) => op === 'evaluate')).toBe(false);
            state(false, 'https://fixture.test/destination', 'Workflow fixture');
            await expect(opened).resolves.toMatchObject({ title: 'Workflow fixture', url: 'https://fixture.test/destination' });
            expect(mocks.request.mock.calls.filter(([op]) => op === 'evaluate')).toHaveLength(1);
            expect(mocks.request.mock.calls.some(([op]) => op === 'navigate')).toBe(false);
        } finally {
            await manager.dispose();
        }
    });
});

describe('WebView2 native focus handoff', () => {
    it('initializes, changes and restores page zoom through native controller commands', async () => {
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'workspace', url: 'https://example.test', pageZoomPercent: 150 }, sink);
        expect(mocks.request).toHaveBeenCalledWith('open', expect.objectContaining({ pageZoomPercent: 150 }));
        await view.setBounds(null);
        await view.setPageZoom!(175);
        expect(mocks.request).toHaveBeenLastCalledWith('page-zoom', { viewId: '7:tab:1', pageZoomPercent: 175 });
        await view.navigate('https://other.test/');
        mocks.onEvent({ event: 'state', viewId: '7:tab:1', state: {
            url: 'https://other.test/', title: '', canGoBack: true, canGoForward: false, loading: false,
            errorCode: 'runtime-crashed', error: 'Crashed',
        } });
        await view.nav('reload');
        expect(mocks.request).toHaveBeenCalledWith('open', expect.objectContaining({ pageZoomPercent: 175, url: 'https://other.test/' }));
        mocks.request.mockRejectedValueOnce(new Error('Zoom unsupported'));
        await expect(view.setPageZoom!(125)).rejects.toThrow('Zoom unsupported');
        await view.setPageZoom!(100);
        expect(mocks.request).toHaveBeenLastCalledWith('page-zoom', { viewId: '7:tab:1', pageZoomPercent: 100 });
        await view.close();
    });

    beforeEach(() => {
        mocks.request.mockReset().mockResolvedValue(undefined);
        mocks.owner.focus.mockClear();
        vi.mocked(sink.closeRequested).mockClear();
        vi.mocked(sink.openMenuRequested).mockClear();
        vi.mocked(sink.focusAddressRequested!).mockClear();
        mocks.running = true;
        mocks.contentBounds = { x: 100, y: 200, width: 640, height: 480 };
        mocks.dipToScreenPoint.mockReset().mockImplementation(point => point);
        mocks.window.on.mockClear();
        mocks.window.setFullScreen.mockClear();
    });

    it('includes the live content origin in physical screen pixels, independent of viewport bounds', async () => {
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'workspace', url: 'https://example.test' }, sink);
        mocks.dipToScreenPoint.mockImplementation(({ x, y }) => ({ x: x * 1.5, y: y * 1.5 }));
        await view.setBounds(bounds);
        expect(mocks.request).toHaveBeenLastCalledWith('bounds', {
            viewId: '7:tab:1', bounds: { ...bounds, contentOrigin: { x: 150, y: 300 } },
        });
        mocks.contentBounds = { x: -800, y: 226, width: 640, height: 480 };
        await view.setBounds(bounds);
        expect(mocks.request).toHaveBeenLastCalledWith('bounds', {
            viewId: '7:tab:1', bounds: { ...bounds, contentOrigin: { x: -1200, y: 339 } },
        });
        await view.setBounds(null);
        expect(mocks.request).toHaveBeenLastCalledWith('bounds', { viewId: '7:tab:1', bounds: null });
    });

    it('refreshes the origin when the owner moves or resizes and preserves it in fullscreen', async () => {
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'workspace', url: 'https://example.test' }, sink);
        await view.setBounds(bounds);
        mocks.contentBounds = { x: 50, y: 80, width: 800, height: 600 };
        for (const [event, reposition] of mocks.window.on.mock.calls) {
            if (event === 'move' || event === 'resize') {
                reposition();
                expect(mocks.request).toHaveBeenLastCalledWith('bounds', {
                    viewId: '7:tab:1', bounds: { ...bounds, contentOrigin: { x: 50, y: 80 } },
                });
            }
        }
        mocks.onEvent({ event: 'fullscreen', viewId: '7:tab:1', fullscreen: true });
        expect(mocks.window.setFullScreen).toHaveBeenLastCalledWith(true);
        expect(mocks.request).toHaveBeenLastCalledWith('bounds', {
            viewId: '7:tab:1', bounds: { x: 0, y: 0, width: 800, height: 600, contentOrigin: { x: 50, y: 80 } },
        });
        mocks.onEvent({ event: 'fullscreen', viewId: '7:tab:1', fullscreen: false });
        expect(mocks.request).toHaveBeenLastCalledWith('bounds', {
            viewId: '7:tab:1', bounds: { ...bounds, contentOrigin: { x: 50, y: 80 } },
        });
    });

    it('forwards close only for the matching live visible native view', async () => {
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'remote-workspace', url: 'https://example.test' }, sink);
        mocks.onEvent({ event: 'close-requested', viewId: '7:tab:1' });
        expect(sink.closeRequested).not.toHaveBeenCalled();
        await view.setBounds(bounds);
        mocks.onEvent({ event: 'close-requested', viewId: '8:tab:1' });
        expect(sink.closeRequested).not.toHaveBeenCalled();
        mocks.onEvent({ event: 'close-requested', viewId: '7:tab:1' });
        expect(sink.closeRequested).toHaveBeenCalledOnce();
        expect(mocks.request).not.toHaveBeenCalledWith('close', expect.anything());
        await view.close();
        mocks.onEvent({ event: 'close-requested', viewId: '7:tab:1' });
        expect(sink.closeRequested).toHaveBeenCalledOnce();
    });

    it('returns focus and forwards add-menu only for a live visible source view', async () => {
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'remote-workspace', url: 'https://example.test' }, sink);
        mocks.onEvent({ event: 'open-menu-requested', viewId: '7:tab:1' });
        expect(sink.openMenuRequested).not.toHaveBeenCalled();
        await view.setBounds(bounds);
        mocks.onEvent({ event: 'open-menu-requested', viewId: '8:tab:1' });
        expect(sink.openMenuRequested).not.toHaveBeenCalled();
        mocks.onEvent({ event: 'open-menu-requested', viewId: '7:tab:1' });
        await vi.waitFor(() => expect(sink.openMenuRequested).toHaveBeenCalledOnce());
        expect(mocks.owner.focus).toHaveBeenCalled();
        expect(mocks.request).toHaveBeenCalledWith('focus-host', { viewId: '7:tab:1' });
        await view.close();
        mocks.onEvent({ event: 'open-menu-requested', viewId: '7:tab:1' });
        expect(sink.openMenuRequested).toHaveBeenCalledOnce();
    });

    it('hands native focus back before forwarding an address request, rejecting hidden and foreign views', async () => {
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'remote-workspace', url: 'https://example.test' }, sink);
        mocks.onEvent({ event: 'focus-address-requested', viewId: '7:tab:1' });
        expect(sink.focusAddressRequested).not.toHaveBeenCalled();
        await view.setBounds(bounds);
        mocks.onEvent({ event: 'focus-address-requested', viewId: '8:tab:1' });
        expect(sink.focusAddressRequested).not.toHaveBeenCalled();
        mocks.onEvent({ event: 'focus-address-requested', viewId: '7:tab:1' });
        await vi.waitFor(() => expect(sink.focusAddressRequested).toHaveBeenCalledOnce());
        expect(mocks.request).toHaveBeenCalledWith('focus-host', { viewId: '7:tab:1' });
        expect(mocks.owner.focus.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(sink.focusAddressRequested!).mock.invocationCallOrder[0]);
        await view.close();
        mocks.onEvent({ event: 'focus-address-requested', viewId: '7:tab:1' });
        expect(sink.focusAddressRequested).toHaveBeenCalledOnce();
    });

    it('returns focus and forwards reopen-closed only for a live visible source view', async () => {
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'remote-workspace', url: 'https://example.test' }, sink);
        mocks.onEvent({ event: 'reopen-closed-requested', viewId: '7:tab:1' });
        expect(sink.reopenClosedRequested).not.toHaveBeenCalled();
        await view.setBounds(bounds);
        mocks.onEvent({ event: 'reopen-closed-requested', viewId: '8:tab:1' });
        expect(sink.reopenClosedRequested).not.toHaveBeenCalled();
        mocks.onEvent({ event: 'reopen-closed-requested', viewId: '7:tab:1' });
        await vi.waitFor(() => expect(sink.reopenClosedRequested).toHaveBeenCalledOnce());
        expect(mocks.request).toHaveBeenCalledWith('focus-host', { viewId: '7:tab:1' });
        expect(mocks.owner.focus.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(sink.reopenClosedRequested!).mock.invocationCallOrder[0]);
        expect(sink.openMenuRequested).not.toHaveBeenCalled();
        await view.close();
        mocks.onEvent({ event: 'reopen-closed-requested', viewId: '7:tab:1' });
        expect(sink.reopenClosedRequested).toHaveBeenCalledOnce();
    });

    it('forwards Ctrl+1–9 and Ctrl holds only for an opted-in, visible source view', async () => {
        const tabShortcut = vi.fn();
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'workspace', url: 'https://example.test' }, { ...sink, tabShortcut });
        await view.setBounds(bounds);
        // Not opted in: a stray helper event is dropped.
        mocks.onEvent({ event: 'tab-shortcut-requested', viewId: '7:tab:1', digit: 1 });
        mocks.onEvent({ event: 'tab-modifier', viewId: '7:tab:1', held: true });
        await Promise.resolve();
        expect(tabShortcut).not.toHaveBeenCalled();

        await view.setTabShortcuts!(true);
        expect(mocks.request).toHaveBeenCalledWith('tab-shortcuts', { viewId: '7:tab:1', tabShortcuts: true });
        mocks.request.mockClear();
        await view.setTabShortcuts!(true);
        expect(mocks.request).not.toHaveBeenCalledWith('tab-shortcuts', expect.anything());

        mocks.onEvent({ event: 'tab-modifier', viewId: '7:tab:1', held: true });
        expect(tabShortcut).toHaveBeenLastCalledWith({ held: true });
        for (const digit of [0, 10, 1.5, '2']) mocks.onEvent({ event: 'tab-shortcut-requested', viewId: '7:tab:1', digit });
        mocks.onEvent({ event: 'tab-shortcut-requested', viewId: '8:tab:1', digit: 3 });
        mocks.onEvent({ event: 'tab-shortcut-requested', viewId: '7:tab:1', digit: 3 });
        await vi.waitFor(() => expect(tabShortcut).toHaveBeenLastCalledWith({ digit: 3 }));
        expect(tabShortcut).toHaveBeenCalledTimes(2);
        // Native focus returns to the SPA before the switch.
        expect(mocks.request).toHaveBeenCalledWith('focus-host', { viewId: '7:tab:1' });
        expect(mocks.owner.focus.mock.invocationCallOrder.at(-1)).toBeLessThan(tabShortcut.mock.invocationCallOrder.at(-1)!);

        // A hidden view does not switch tabs.
        await view.setBounds(null);
        mocks.onEvent({ event: 'tab-shortcut-requested', viewId: '7:tab:1', digit: 4 });
        await Promise.resolve();
        expect(tabShortcut).toHaveBeenCalledTimes(2);
        await view.setTabShortcuts!(false);
        expect(mocks.request).toHaveBeenCalledWith('tab-shortcuts', { viewId: '7:tab:1', tabShortcuts: false });
        mocks.onEvent({ event: 'tab-modifier', viewId: '7:tab:1', held: true });
        expect(tabShortcut).toHaveBeenCalledTimes(2);
        await view.close();
    });

    it('does not start a helper when no browser view is present', async () => {
        const host = new NativeBrowserHost('webview2', 'profile');
        await host.focusOwner(1);
        expect(mocks.request).not.toHaveBeenCalled();
    });

    it('returns focus only for visible views belonging to the requesting window', async () => {
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 1, viewId: 'tab', sessionKey: 'workspace', url: 'https://example.test' }, sink);
        await view.setBounds(bounds);
        mocks.request.mockClear();
        await host.focusOwner(2);
        expect(mocks.request).not.toHaveBeenCalled();
        await host.focusOwner(1);
        expect(mocks.request).toHaveBeenCalledExactlyOnceWith('focus-host', { viewId: '1:tab:1' });
        await view.setBounds(null);
        mocks.request.mockClear();
        await host.focusOwner(1);
        expect(mocks.request).not.toHaveBeenCalled();
    });

    it('ignores closed views and stopped helpers', async () => {
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 1, viewId: 'tab', sessionKey: 'workspace', url: 'https://example.test' }, sink);
        await view.setBounds(bounds);
        mocks.running = false;
        mocks.request.mockClear();
        await host.focusOwner(1);
        expect(mocks.request).not.toHaveBeenCalled();
        mocks.running = true;
        await view.close();
        mocks.request.mockClear();
        await host.focusOwner(1);
        expect(mocks.request).not.toHaveBeenCalled();
    });

    it('surfaces native focus handoff failures', async () => {
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 1, viewId: 'tab', sessionKey: 'workspace', url: 'https://example.test' }, sink);
        await view.setBounds(bounds);
        mocks.request.mockRejectedValueOnce(new Error('Native focus failed'));
        await expect(host.focusOwner(1)).rejects.toThrow('Native focus failed');
    });

    it('also releases native keyboard focus when the browser tabs back into the host', async () => {
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 1, viewId: 'tab', sessionKey: 'workspace', url: 'https://example.test' }, sink);
        await view.setBounds(bounds);
        mocks.request.mockClear();
        mocks.onEvent({ event: 'focus-host', viewId: '1:tab:1' });
        expect(mocks.owner.focus).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledExactlyOnceWith('focus-host', { viewId: '1:tab:1' }));
    });
});

it.each([false, true])('preserves quoted session values and auth-cookie parts through WebView2 (with page: %s)', async withPage => {
    mocks.request.mockClear();
    const host = new NativeBrowserHost('webview2', 'profile');
    const sink: BrowserEventSink = { state: vi.fn(), newTab: vi.fn(), download: vi.fn(), closeRequested: vi.fn(), openMenuRequested: vi.fn() };
    const target = withPage ? await host.create({ ownerId: 7, viewId: 'import', sessionKey: 'workspace', url: 'https://login.example.com' }, sink) : host;
    const { parseBrowserCookies } = await import('../src/browser-cookie-import');
    const cookies = parseBrowserCookies('original.example.com', JSON.stringify([
        { name: 'fixture_session', value: '"fixture\\segment"', httpOnly: true },
        { name: 'fixture_auth_0', value: 'fixture-part-0==%2F+/', httpOnly: true },
        { name: 'fixture_auth_1', value: 'fixture-part-1==', httpOnly: true },
    ]));
    mocks.request.mockClear();
    await target.importCookies!(cookies);
    expect(mocks.request).toHaveBeenCalledExactlyOnceWith('import-profile-cookies', { cookies });
});

it.each([false, true])('sends pair and JSON expiry in Unix seconds to WebView2, retaining JSON sessions (with page: %s)', async withPage => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_123);
    try {
        const { parseBrowserCookies } = await import('../src/browser-cookie-import');
        const host = new NativeBrowserHost('webview2', 'profile');
        const target = withPage ? await host.create({ ownerId: 7, viewId: 'import', sessionKey: 'workspace', url: 'https://login.example.com' }, sink) : host;
        mocks.request.mockClear();
        const pairs = parseBrowserCookies('original.example.com', 'fixture_pair=token');
        const json = parseBrowserCookies('original.example.com', JSON.stringify([
            { name: 'fixture_persistent', value: 'token', expires: 1_800_003_600.5 },
            { name: 'fixture_session', value: 'token', session: true, expirationDate: 1_800_003_600 },
        ]));
        await target.importCookies!(pairs);
        await target.importCookies!(json);
        expect(pairs[0].expirationDate).toBe(1_802_592_000.123);
        expect(json[0].expirationDate).toBe(1_800_003_600.5);
        expect(json[1]).not.toHaveProperty('expirationDate');
        expect(mocks.request.mock.calls).toEqual([['import-profile-cookies', { cookies: pairs }], ['import-profile-cookies', { cookies: json }]]);
    } finally { clock.mockRestore(); }
});

describe('WebView2 explicit history events', () => {
    const historySink: BrowserEventSink = { ...sink, state: vi.fn(), visited: vi.fn(), titleUpdated: vi.fn() };
    const state = { url: 'https://tab.test/', title: 'Tab', canGoBack: false, canGoForward: false, loading: false };
    it('qualifies committed document events by native source, excluding same-URL popups and missing source metadata', async () => {
        const documentCommitted = vi.fn(), documentTitleUpdated = vi.fn();
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'workspace', url: state.url },
            { ...historySink, documentCommitted, documentTitleUpdated });
        for (const event of ['visited', 'title-updated']) {
            mocks.onEvent({ event, viewId: '7:tab:1', sourceViewId: '7:tab:1:popup:1', url: state.url, title: 'Popup' });
            mocks.onEvent({ event, viewId: '7:tab:1', url: state.url, title: 'Unqualified' });
        }
        expect(documentCommitted).not.toHaveBeenCalled();
        expect(documentTitleUpdated).not.toHaveBeenCalled();
        mocks.onEvent({ event: 'visited', viewId: '7:tab:1', sourceViewId: '7:tab:1', url: state.url, title: 'Document' });
        mocks.onEvent({ event: 'title-updated', viewId: '7:tab:1', sourceViewId: '7:tab:1', url: state.url, title: 'Updated' });
        expect(documentCommitted).toHaveBeenCalledExactlyOnceWith(state.url, 'Document');
        expect(documentTitleUpdated).toHaveBeenCalledExactlyOnceWith(state.url, 'Updated');
        await view.close();
    });
    it('invalidates the committed copy identity at the start of a new native navigation', async () => {
        const navigationStarted = vi.fn();
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'workspace', url: state.url }, { ...historySink, navigationStarted });
        mocks.onEvent({ event: 'state', viewId: '7:tab:1', state });
        mocks.onEvent({ event: 'state', viewId: '7:tab:1', state: { ...state, loading: true } });
        mocks.onEvent({ event: 'state', viewId: '7:tab:1', state: { ...state, loading: true } });
        expect(navigationStarted).toHaveBeenCalledOnce();
        await view.close();
        mocks.onEvent({ event: 'state', viewId: '7:tab:1', state: { ...state, loading: true } });
        expect(navigationStarted).toHaveBeenCalledOnce();
    });

    beforeEach(() => {
        mocks.request.mockReset().mockResolvedValue(undefined);
        mocks.running = true;
        vi.mocked(historySink.visited!).mockClear();
        vi.mocked(historySink.titleUpdated!).mockClear();
        vi.mocked(historySink.state).mockClear();
    });

    it('records explicit final URLs while state replay, snapshots and placement do not record', async () => {
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'workspace', url: state.url }, historySink);
        mocks.onEvent({ event: 'state', viewId: '7:tab:1', state });
        view.snapshot();
        await view.setBounds(bounds);
        await view.setBounds(null);
        mocks.onEvent({ event: 'state', viewId: '7:tab:1', state });
        expect(historySink.visited).not.toHaveBeenCalled();
        expect(historySink.titleUpdated).not.toHaveBeenCalled();
        const url = 'http://127.0.0.1/Final?Case=Keep#fragment';
        mocks.onEvent({ event: 'visited', viewId: '7:tab:1', url, title: 'Final' });
        mocks.onEvent({ event: 'title-updated', viewId: '7:tab:1', url, title: 'New title' });
        expect(historySink.visited).toHaveBeenCalledExactlyOnceWith(url, 'Final');
        expect(historySink.titleUpdated).toHaveBeenCalledExactlyOnceWith(url, 'New title');
        expect(view.snapshot()).toMatchObject(state);
        await view.close();
    });

    it('keeps popup documents independent from tab navigation state', async () => {
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'workspace', url: state.url }, historySink);
        mocks.onEvent({ event: 'state', viewId: '7:tab:1', state });
        mocks.onEvent({ event: 'visited', viewId: '7:tab:1', url: 'https://auth.test/login', title: 'Sign in' });
        mocks.onEvent({ event: 'title-updated', viewId: '7:tab:1', url: 'https://auth.test/login', title: 'Signed in' });
        expect(historySink.visited).toHaveBeenCalledExactlyOnceWith('https://auth.test/login', 'Sign in');
        expect(historySink.titleUpdated).toHaveBeenCalledExactlyOnceWith('https://auth.test/login', 'Signed in');
        expect(view.snapshot()).toMatchObject(state);
        await view.close();
    });

    it('rejects malformed/non-HTTP events and callbacks for foreign or closed views', async () => {
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'workspace', url: state.url }, historySink);
        for (const event of ['visited', 'title-updated']) {
            for (const fields of [
                { url: 'file:///tmp/preview.html', title: 'Preview' },
                { url: 'about:blank', title: 'Blank' },
                { url: 'javascript:alert(1)', title: 'Script' },
                { url: 'https://exa\nmple.test/', title: 'Invalid' },
                { url: 'https://example.test/', title: 1 },
                { url: 1, title: 'Invalid' },
                { url: 'https://example.test/' },
            ]) { mocks.onEvent({ event, viewId: '7:tab:1', ...fields }); }
            mocks.onEvent({ event, viewId: '8:tab:1', url: state.url, title: state.title });
        }
        await view.close();
        for (const event of ['visited', 'title-updated']) {
            mocks.onEvent({ event, viewId: '7:tab:1', url: state.url, title: state.title });
        }
        expect(historySink.visited).not.toHaveBeenCalled();
        expect(historySink.titleUpdated).not.toHaveBeenCalled();
    });

    it('routes events to their exact owner and rejects callbacks after same-tab recreation', async () => {
        const host = new NativeBrowserHost('webview2', 'profile');
        const other: BrowserEventSink = { ...historySink, visited: vi.fn(), titleUpdated: vi.fn() };
        const first = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'workspace-a', url: state.url }, historySink);
        const second = await host.create({ ownerId: 8, viewId: 'tab', sessionKey: 'workspace-b', url: state.url }, other);
        mocks.onEvent({ event: 'visited', viewId: '8:tab:2', url: 'https://other.test/', title: 'Other' });
        expect(other.visited).toHaveBeenCalledExactlyOnceWith('https://other.test/', 'Other');
        expect(historySink.visited).not.toHaveBeenCalled();
        await first.close();
        const replacement = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'workspace-a', url: state.url }, historySink);
        mocks.onEvent({ event: 'visited', viewId: '7:tab:1', url: state.url, title: state.title });
        mocks.onEvent({ event: 'title-updated', viewId: '7:tab:1', url: state.url, title: state.title });
        expect(historySink.visited).not.toHaveBeenCalled();
        expect(historySink.titleUpdated).not.toHaveBeenCalled();
        mocks.onEvent({ event: 'visited', viewId: '7:tab:3', url: state.url, title: state.title });
        expect(historySink.visited).toHaveBeenCalledOnce();
        await replacement.close();
        await second.close();
    });

    it('persists sanitized visits and titles without resurrecting deletions from state or title events', async () => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'skiff-history-'));
        const history = new BrowserHistoryStore(directory);
        const pending: Promise<unknown>[] = [];
        const persistentSink: BrowserEventSink = {
            ...historySink,
            visited: (url, title) => { pending.push(history.recordVisit('webview2', url, title)); },
            titleUpdated: (url, title) => { pending.push(history.updateTitle('webview2', url, title)); },
        };
        try {
            const host = new NativeBrowserHost('webview2', 'profile');
            const view = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'workspace', url: state.url }, persistentSink);
            const url = 'https://user:secret@final.test/Path?q=Case#Part';
            for (let visit = 0; visit < 2; visit++) { mocks.onEvent({ event: 'visited', viewId: '7:tab:1', url, title: 'Final' }); }
            mocks.onEvent({ event: 'title-updated', viewId: '7:tab:1', url, title: 'Updated' });
            await Promise.all(pending);
            const entries = (await history.query()).entries;
            expect(entries).toEqual([expect.objectContaining({ url: 'https://final.test/Path?q=Case#Part', title: 'Updated', visitCount: 2 })]);
            expect((await new BrowserHistoryStore(directory).query()).entries).toEqual(entries);
            await history.delete(entries[0].url);
            mocks.onEvent({ event: 'title-updated', viewId: '7:tab:1', url, title: 'Late title' });
            mocks.onEvent({ event: 'state', viewId: '7:tab:1', state });
            await Promise.all(pending);
            expect((await history.query()).entries).toEqual([]);
            mocks.onEvent({ event: 'visited', viewId: '7:tab:1', url, title: 'New visit' });
            await Promise.all(pending);
            expect((await history.query()).entries).toEqual([expect.objectContaining({ visitCount: 1, title: 'New visit' })]);
            await view.close();
        } finally { fs.rmSync(directory, { recursive: true, force: true }); }
    });
});

describe('WebView2 agent navigation approval gate', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.request.mockReset().mockResolvedValue(undefined);
        mocks.running = true;
        gates = 0;
    });

    async function opened(navigationGate?: (url: string, popoutViewId?: string) => boolean | Promise<boolean>) {
        const popups = new Map<string, BrowserHostedView>();
        const gateSink: BrowserEventSink = { ...sink, navigationGate: vi.fn(navigationGate ?? (() => true)),
            controlPopoutOpened: vi.fn((id, popup) => popups.set(id, popup)), controlPopoutClosed: vi.fn(id => popups.delete(id)) };
        const host = new NativeBrowserHost('webview2', 'profile');
        const root = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'workspace', url: 'https://start.test/', navigationGate: true }, gateSink);
        return { host, root, sink: gateSink, popups };
    }
    let gates = 0;
    const gate = () => ++gates;
    const released = () => mocks.request.mock.calls.filter(([op, payload]) => op === 'navigation-decision' && payload.allow);
    const refused = () => mocks.request.mock.calls.filter(([op, payload]) => op === 'navigation-decision' && !payload.allow).map(([, payload]) => payload.gateId);

    it('waits for a new page to draw, because Chromium drops clicks until then', async () => {
        const h = await opened();
        const load = () => { for (const loading of [true, false]) mocks.onEvent({ event: 'state', viewId: '7:tab:1',
            state: { url: 'https://tab.test/', title: '', loading, canGoBack: false, canGoForward: false } }); };
        const asked = () => mocks.request.mock.calls.filter(([op, payload]) => op === 'evaluate' && payload?.expression === NATIVE_HAS_DRAWN).length;
        const wait = async () => {
            const start = performance.now();
            await h.root.waitForControlReady!(new AbortController().signal);
            return performance.now() - start;
        };
        let drawn = true;
        mocks.request.mockImplementation(async op => op === 'evaluate' ? { value: drawn } : undefined);
        try {
            load();
            expect(await wait()).toBeLessThan(NATIVE_FIRST_DRAW_MS - 100);
            expect(asked()).toBe(1);
            // Only frames, or in the background: it never reports a drawing, and takes clicks after the engine's limit.
            drawn = false;
            load();
            expect(await wait()).toBeGreaterThanOrEqual(NATIVE_FIRST_DRAW_MS - 5);
            // A page that has been there for a while is not asked again.
            const before = asked();
            expect(await wait()).toBeLessThan(100);
            expect(asked()).toBe(before);
        } finally {
            await h.host.dispose();
        }
    });

    it('keeps control pending across a cancelled load until approval and the redirected document settle', async () => {
        let decide!: (allow: boolean) => void;
        const h = await opened(() => new Promise<boolean>(resolve => { decide = resolve; }));
        const state = (loading: boolean, url: string) => mocks.onEvent({
            event: 'state', viewId: '7:tab:1',
            state: { url, title: '', loading, canGoBack: false, canGoForward: false },
        });
        const controller = new AbortController();
        try {
            mocks.onEvent({ event: 'navigation-gate', gateId: gate(), viewId: '7:tab:1', url: 'https://other.test/login' });
            state(false, 'about:blank');
            let ready = false;
            const waiting = Promise.resolve(h.root.waitForControlReady?.(controller.signal)).then(() => { ready = true; });
            await new Promise(resolve => setTimeout(resolve, 40));
            expect(ready).toBe(false);
            mocks.request.mockImplementation(async op => {
                if (op === 'navigation-decision') state(true, 'https://other.test/login');
            });
            decide(true);
            await vi.waitFor(() => expect(released()).toHaveLength(1));
            await new Promise(resolve => setTimeout(resolve, 40));
            expect(ready).toBe(false);
            state(false, 'https://other.test/destination');
            await waiting;
            expect(ready).toBe(true);
        } finally {
            controller.abort();
            await h.host.dispose();
        }
    });

    it('opens gated, toggles root and popup gates natively, and keeps popups gated while their root is', async () => {
        const h = await opened();
        expect(mocks.request).toHaveBeenCalledWith('open', expect.objectContaining({ viewId: '7:tab:1', navigationGate: true }));
        mocks.onEvent({ event: 'popup-opened', viewId: '7:tab:1:popup:1', rootId: '7:tab:1', url: 'https://start.test/popup' });
        const [, popup] = [...h.popups][0];
        mocks.request.mockClear();
        await popup.setNavigationGate!(true);
        expect(mocks.request).toHaveBeenLastCalledWith('navigation-gate', { viewId: '7:tab:1:popup:1', navigationGate: true });
        await popup.setNavigationGate!(false);
        expect(mocks.request).toHaveBeenLastCalledWith('navigation-gate', { viewId: '7:tab:1:popup:1', navigationGate: true });
        mocks.request.mockClear();
        await h.root.setNavigationGate!(false);
        expect(mocks.request.mock.calls).toEqual([
            ['navigation-gate', { viewId: '7:tab:1', navigationGate: false }],
            ['navigation-gate', { viewId: '7:tab:1:popup:1', navigationGate: false }],
        ]);
        mocks.request.mockClear();
        await h.root.setNavigationGate!(false);
        expect(mocks.request).not.toHaveBeenCalled();
        await h.host.dispose();
    });

    it.each(['denied', 'failed', 'cancelled', 'closed'] as const)('reports %s approval waits without reading the cancelled document', async outcome => {
        let decide!: (allow: boolean) => void;
        const h = await opened(() => new Promise<boolean>(resolve => { decide = resolve; }));
        const controller = new AbortController();
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            mocks.onEvent({ event: 'navigation-gate', gateId: gate(), viewId: '7:tab:1', url: 'https://other.test/login' });
            mocks.onEvent({ event: 'state', viewId: '7:tab:1', state: {
                url: 'about:blank', title: '', loading: false, canGoBack: false, canGoForward: false,
            } });
            const waiting = h.root.waitForControlReady!(controller.signal);
            const rejected = expect(waiting).rejects.toThrow({
                denied: 'denied', failed: 'native navigation failed', cancelled: 'aborted', closed: 'closed',
            }[outcome]);
            if (outcome === 'closed') await h.root.close();
            else if (outcome === 'cancelled') controller.abort(new Error('cancelled'));
            else {
                if (outcome === 'failed') mocks.request.mockRejectedValueOnce(new Error('native navigation failed'));
                decide(outcome !== 'denied');
            }
            await rejected;
        } finally {
            controller.abort();
            await h.host.dispose();
            log.mockRestore();
        }
    });

    it('releases a held navigation only after the sink allows it', async () => {
        let decide!: (allow: boolean) => void;
        const h = await opened(() => new Promise<boolean>(resolve => { decide = resolve; }));
        mocks.onEvent({ event: 'navigation-gate', gateId: gate(), viewId: '7:tab:1', url: 'https://other.test/login' });
        expect(h.sink.navigationGate).toHaveBeenCalledExactlyOnceWith('https://other.test/login');
        await Promise.resolve();
        expect(released()).toEqual([]);
        decide(true);
        await vi.waitFor(() => expect(released()).toEqual([['navigation-decision', { viewId: '7:tab:1', gateId: 1, allow: true }]]));
        // Deny leaves the previous page.
        mocks.onEvent({ event: 'navigation-gate', gateId: gate(), viewId: '7:tab:1', url: 'https://blocked.test/' });
        decide(false);
        await vi.waitFor(() => expect(refused()).toEqual([2]));
        expect(released()).toHaveLength(1);
        await h.host.dispose();
    });

    it.each(['navigate', 'stop'] as const)('retires a pending readiness wait on manual %s without replaying its approval', async action => {
        let decide!: (allow: boolean) => void;
        const h = await opened(() => new Promise<boolean>(resolve => { decide = resolve; }));
        const controller = new AbortController();
        try {
            mocks.onEvent({ event: 'navigation-gate', gateId: gate(), viewId: '7:tab:1', url: 'https://other.test/login' });
            mocks.onEvent({ event: 'state', viewId: '7:tab:1', state: {
                url: 'https://start.test/', title: '', loading: false, canGoBack: false, canGoForward: false,
            } });
            if (action === 'navigate') await h.root.navigate('https://typed.test/');
            else await h.root.nav('stop');
            decide(true);
            await h.root.waitForControlReady!(controller.signal);
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(released()).toEqual([]);
        } finally {
            controller.abort();
            await h.host.dispose();
        }
    });

    it('asks through the root sink with the public popout id for popup navigations', async () => {
        const h = await opened();
        mocks.onEvent({ event: 'popup-opened', viewId: '7:tab:1:popup:1', rootId: '7:tab:1', url: 'https://start.test/popup' });
        const [id] = [...h.popups][0];
        mocks.onEvent({ event: 'navigation-gate', gateId: gate(), viewId: '7:tab:1:popup:1', url: 'https://sso.test/' });
        expect(h.sink.navigationGate).toHaveBeenCalledExactlyOnceWith('https://sso.test/', id);
        await vi.waitFor(() => expect(released()).toEqual([['navigation-decision', { viewId: '7:tab:1:popup:1', gateId: 1, allow: true }]]));
        await h.host.dispose();
    });

    it('drops late approvals after a newer navigation, a newer gate, closure, or invalid events', async () => {
        const decisions: Array<(allow: boolean) => void> = [];
        const h = await opened(() => new Promise<boolean>(resolve => { decisions.push(resolve); }));
        mocks.onEvent({ event: 'navigation-gate', gateId: gate(), viewId: '7:tab:1', url: 'https://first.test/' });
        await h.root.navigate('https://typed.test/');
        decisions[0](true);
        mocks.onEvent({ event: 'navigation-gate', gateId: gate(), viewId: '7:tab:1', url: 'https://older.test/' });
        mocks.onEvent({ event: 'navigation-gate', gateId: gate(), viewId: '7:tab:1', url: 'https://newer.test/' });
        decisions[1](true);
        for (const message of [{ url: 'file:///C:/x.html' }, { url: 42 }, { viewId: 'foreign', url: 'https://x.test/' }]) {
            mocks.onEvent({ event: 'navigation-gate', gateId: gate(), viewId: '7:tab:1', ...message });
        }
        expect(decisions).toHaveLength(3);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(released()).toEqual([]);
        // The replaced one and the two addresses that cannot be opened.
        expect(refused()).toEqual([2, 4, 5]);
        await h.root.close();
        decisions[2](true);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(released()).toEqual([]);
        await h.host.dispose();
    });
});

describe('WebView2 site information facts', () => {
    beforeEach(() => { vi.clearAllMocks(); mocks.request.mockReset().mockResolvedValue(undefined); });

    it('reports the helper certificate without calling the site strict, counts cookies only, and hides failures', async () => {
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 7, viewId: 'site', sessionKey: 'workspace', url: 'https://fixture.test/' }, sink);
        const certificate = { subject: 'fixture.test', issuer: 'Fixture CA', validStart: 1, validExpiry: 2 };
        mocks.request.mockReset().mockImplementation(async (op: string) => op === 'cookie-count' ? { count: 2 } : { certificateError: false, certificate });
        expect(await view.siteFacts!('https://fixture.test/page')).toEqual({ rejectsInvalidCertificates: false, certificateError: false, certificate, cookieCount: 2 });
        mocks.request.mockReset().mockResolvedValue({ certificateError: true });
        expect(await view.siteFacts!()).toEqual({ rejectsInvalidCertificates: false, certificateError: true });
        mocks.request.mockReset().mockRejectedValue(new Error('secret=value'));
        expect(await view.siteFacts!('https://fixture.test/')).toEqual({ rejectsInvalidCertificates: false, certificateError: false });
        await host.dispose();
    });
});

describe('WebView2 managed native download routing', () => {
    beforeEach(() => { vi.clearAllMocks(); mocks.request.mockReset().mockResolvedValue(undefined); });
    it('reports native admission limits and setup failures without failing other browser views', async () => {
        const host = new NativeBrowserHost('webview2', 'profile');
        const download = vi.fn(), state = vi.fn();
        try {
            await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'w', url: 'https://fixture.test/' }, { ...sink, download, state });
            mocks.onEvent({ event: 'download', viewId: '7:tab:1', url: 'blob:https://fixture.test/id', reason: 'limit' });
            expect(download).toHaveBeenLastCalledWith({ viewId: 'tab', url: 'Local or private source', ok: false,
                error: 'Too many active downloads or pending approvals.' });
            mocks.onEvent({ event: 'download-error', viewId: '7:tab:1' });
            expect(download).toHaveBeenLastCalledWith({ viewId: 'tab', url: 'Local or private source', ok: false,
                error: 'The native download could not be managed safely.' });
            expect(state).not.toHaveBeenCalled();
        } finally { await host.dispose(); }
    });
    it.each(['blob:https://fixture.test/native-id', 'http://fixture.test/file.csv', 'https://fixture.test/file.csv?private=value'])(
        'preserves native %s operations and routes completion after source closure', async url => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-native-download-host-'));
            const file = path.join(dir, 'report.csv'); fs.writeFileSync(file, 'a,b\n1');
            const store = new BrowserDownloadStore(dir);
            const choose = vi.fn(async () => file), approval = { current: () => true, dispose: vi.fn() };
            const downloadApproval = vi.fn(() => approval);
            const host = new NativeBrowserHost('webview2', 'profile', store, choose, ownerId => ownerId === 7);
            try {
                const view = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'w', url: 'https://fixture.test/' }, { ...sink, downloadApproval });
                const downloadId = '00000000-0000-0000-0000-000000000001';
                mocks.onEvent({ event: 'download', viewId: '7:tab:1', downloadId, url, filename: '../../report?.csv' });
                await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledWith('download-decide', {
                    viewId: '7:tab:1', downloadId, action: 'approve', destination: file,
                }));
                expect(choose).toHaveBeenCalledExactlyOnceWith(7, 'report_.csv');
                await view.close();
                mocks.onEvent({ event: 'download-progress', viewId: '8:tab:1', downloadId, state: 'completed', received: 5, total: 5, final: true, canPause: false, canResume: false });
                expect((await store.query()).entries[0].active).toBe(true);
                mocks.onEvent({ event: 'download-progress', viewId: '7:tab:1', downloadId, state: 'completed', received: 5, total: 5, final: true, canPause: false, canResume: false });
                const record = (await store.query()).entries[0];
                expect(record).toMatchObject({ engine: 'webview2', state: 'completed', fileAvailable: true });
                expect(JSON.stringify(record)).not.toContain(file);
                expect(shell.openExternal).not.toHaveBeenCalled();
            } finally { await host.dispose(); await store.dispose(); fs.rmSync(dir, { recursive: true, force: true }); }
        },
    );
    it('rejects unregistered, foreign and stale native sources before native approval', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-native-download-owner-'));
        const store = new BrowserDownloadStore(dir);
        let finish!: (file: string) => void;
        const choose = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
        const host = new NativeBrowserHost('webview2', 'profile', store, choose, id => id === 7);
        try {
            const downloadApproval = () => ({ current: () => true, dispose() {} });
            await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'w', url: 'https://fixture.test/' }, { ...sink, downloadApproval });
            await host.create({ ownerId: 8, viewId: 'tab', sessionKey: 'remote:w', url: 'https://fixture.test/' }, { ...sink, downloadApproval });
            const event = (viewId: string, index: number) => ({
                event: 'download', viewId, downloadId: `00000000-0000-0000-0000-00000000000${index}`,
                url: 'blob:https://fixture.test/native-id', filename: 'report.csv',
            });
            mocks.onEvent(event('foreign', 1));
            mocks.onEvent(event('8:tab:2', 2));
            expect(choose).not.toHaveBeenCalled();
            mocks.onEvent(event('7:tab:1', 3));
            expect(choose).toHaveBeenCalledOnce();
            mocks.onEvent({ event: 'document-starting', viewId: '7:tab:1' });
            finish(path.join(dir, 'late.csv'));
            await Promise.resolve(); await Promise.resolve();
            expect(mocks.request.mock.calls.some(([op, payload]) => op === 'download-decide' && payload.action === 'approve')).toBe(false);
            expect((await store.query()).entries[0]).toMatchObject({ state: 'cancelled', fileAvailable: false });
        } finally { await host.dispose(); await store.dispose(); fs.rmSync(dir, { recursive: true, force: true }); }
    });
});

it('rejects an outdated native helper without replaying authenticated/non-idempotent download URLs', async () => {
    const host = new NativeBrowserHost('webview2', 'profile');
    const download = vi.fn();
    const view = await host.create({ ownerId: 7, viewId: 'fallback-download', sessionKey: 'workspace', url: 'https://files.test/source' }, { ...sink, download });
    const nativeId = mocks.request.mock.calls.filter(call => call[0] === 'open').at(-1)![1].viewId;
    mocks.onEvent({ event: 'download', viewId: nativeId, url: 'https://user:secret@files.test/file?auth=token#private' });
    expect(shell.openExternal).not.toHaveBeenCalled();
    expect(download).toHaveBeenCalledWith({ viewId: 'fallback-download', url: 'files.test', ok: false,
        error: 'Native download management is unavailable. Rebuild or update the desktop app.' });
    expect(JSON.stringify(download.mock.calls)).not.toMatch(/secret|token|private|auth=/);
    await view.close();
    download.mockClear();
    mocks.onEvent({ event: 'download', viewId: nativeId, url: 'https://files.test/file' });
    expect(download).not.toHaveBeenCalled();
});

describe('WebView2 site icons', () => {
    beforeEach(() => { vi.clearAllMocks(); mocks.request.mockReset().mockResolvedValue(undefined); });
    it('forwards the native icon with root state, drops it when the helper clears it, and ignores popups', async () => {
        const icon = 'data:image/png;base64,iVBORw0KGgo=';
        const host = new NativeBrowserHost('webview2', 'profile');
        const view = await host.create({ ownerId: 7, viewId: 'tab', sessionKey: 'workspace', url: 'https://fixture.test/' }, sink);
        const state = { url: 'https://fixture.test/', title: 'Fixture', loading: false, canGoBack: false, canGoForward: false };
        mocks.onEvent({ event: 'state', viewId: '7:tab:1', state: { ...state, favicon: icon } });
        expect(sink.state).toHaveBeenLastCalledWith(expect.objectContaining({ viewId: 'tab', favicon: icon }));
        expect(view.snapshot().favicon).toBe(icon);
        mocks.onEvent({ event: 'state', viewId: '7:tab:1', state: { ...state, url: 'https://other.test/', loading: true } });
        expect(vi.mocked(sink.state).mock.lastCall![0]).not.toHaveProperty('favicon');
        mocks.onEvent({ event: 'state', viewId: '7:tab:1', state: { ...state, favicon: 42 } });
        expect(vi.mocked(sink.state).mock.lastCall![0]).not.toHaveProperty('favicon');
        await view.close();
    });
});
