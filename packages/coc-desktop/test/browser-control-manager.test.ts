import { describe, expect, it, vi } from 'vitest';
import { BrowserHostManager } from '../src/browser-host-manager';
import { BrowserControlPage } from '@plusplusoneplusplus/coc/browser-control';
import { cdpBacked } from './cdp-backed-view';
import type { RichClipboard } from '../src/browser-rich-clipboard';
import type { BrowserCommand } from '@plusplusoneplusplus/coc-shared/coc';
import type { BrowserEngineHost, BrowserHostedView, BrowserEventSink, BrowserViewRequest } from '../src/browser-host-contract';
import { BROWSER_CONTROL_NAVIGATION_CHECK_CHANNEL, BROWSER_CONTROL_REVEAL_CHANNEL, validateBrowserControlPlacement, type BrowserControlPlacement } from '../src/browser-control-command';
import { BROWSER_VIEW_NEW_TAB_CHANNEL } from '../src/browser-view-policy';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';

/** `gated` hosts hold every main-frame load at the sink's navigation gate, like Electron's onBeforeRequest. */
function harness(redirectTo?: string, richClipboard?: RichClipboard, gated = false, engine: 'electron' | 'webview2' = 'electron') {
    const views: BrowserHostedView[] = [];
    const sinks: BrowserEventSink[] = [];
    const loads: string[] = [];
    const requests: BrowserViewRequest[] = [];
    const host: BrowserEngineHost = {
        engine: 'electron', availability: async () => ({ engine: 'electron', available: true }),
        clearData: async () => {}, dispose: async () => {},
        create: async (request, sink) => {
            sinks.push(sink);
            requests.push(request);
            let url = gated ? '' : redirectTo ?? request.url;
            let loading = false;
            const load = (next: string) => {
                loading = true;
                return Promise.resolve(sink.navigationGate?.(next) ?? true).then(allow => {
                    loading = false;
                    if (allow) { url = next; loads.push(next); }
                });
            };
            if (gated) void load(request.url);
            const view: BrowserHostedView = {
                snapshot: () => ({ viewId: request.viewId, engine: 'electron', url, title: 'Fixture', canGoBack: true, canGoForward: false, loading }),
                navigate: vi.fn(async next => { if (gated) await load(next); else url = next; }), nav: vi.fn(),
                setBounds: vi.fn(), focus: vi.fn(), close: vi.fn(), setNavigationGate: vi.fn(),
                cdp: vi.fn(async (method, params) => {
                    if (method === 'Runtime.evaluate') {
                        if (String(params?.expression).includes('"action":"snapshot"')) return { result: { value: { title: 'Fixture', url, elements: [], nextRef: 1 } } };
                        if (String(params?.expression).includes('"action":"read"')) {
                            const text = '# Fixture\n\nContent';
                            return { result: { value: { text, textTotal: text.length } } };
                        }
                        return { result: { value: { valueJson: '42', valueTruncated: false } } };
                    }
                    return {};
                }),
            };
            views.push(cdpBacked(view));
            return view;
        },
    };
    const send = vi.fn();
    const manager = new BrowserHostManager({
        richClipboard,
        history: { recordVisit: async () => true, updateTitle: async () => true, flush: async () => {}, clearEngine: async () => true },
        hosts: { electron: host, webview2: { ...host, engine: 'webview2' } },
        fileHost: { create: async request => ({
            snapshot: () => ({ viewId: request.viewId, engine: 'electron', url: 'file:///preview', title: '', loading: false, canGoBack: false, canGoForward: false }),
            navigate: () => {}, nav: () => {}, close: () => {}, setBounds: () => {}, focus: () => {},
        }), dispose: async () => {} },
        getDefault: () => engine, saveDefault: () => {}, getPageZoom: () => 100, savePageZoom: () => {}, send, changed: () => {},
    });
    manager.bindControlScope(1, 'w', 'w');
    manager.bindControlScope(2, 'w', 'w');
    manager.bindControlScope(3, 'other', 'other');
    const run = (command: BrowserCommand, selectedTab?: string, processId = 'p', signal?: AbortSignal) =>
        manager.executeControl(1, { id: 'r', workspaceId: 'w', processId, command, selectedTab }, signal);
    return { manager, run, views, sinks, send, loads, requests };
}

describe('main browser control scope and selection', () => {
    it('reads the post-action snapshot again when a late navigation takes the document', async () => {
        const h = harness();
        try {
            const opened = await h.run({ action: 'open', url: 'https://fixture.test/' });
            const cdp = vi.mocked(h.views[0].cdp!);
            const base = cdp.getMockImplementation()!;
            const isSnapshot = (method: string, params?: Record<string, unknown>) => method === 'Runtime.evaluate' && String(params?.expression).includes('"action":"snapshot"');
            let failures: Error[] = [];
            cdp.mockImplementation(async (method, params) => {
                if (isSnapshot(method, params) && failures.length) throw failures.shift()!;
                return base(method, params);
            });
            const snapshots = () => cdp.mock.calls.filter(([method, params]) => isSnapshot(method, params)).length;
            // WebKit runs a form.submit() scheduled during load after readiness; the document goes mid-snapshot.
            cdp.mockClear();
            failures = [new Error('Cannot find context with specified id')];
            await expect(h.run({ action: 'press', key: 'Enter' }, opened.tab)).resolves.toMatchObject({ title: 'Fixture' });
            expect(snapshots()).toBe(2);
            // Bounded: a document that keeps going away fails the action.
            cdp.mockClear();
            failures = Array.from({ length: 5 }, () => new Error('Execution context was destroyed.'));
            await expect(h.run({ action: 'press', key: 'Enter' }, opened.tab)).rejects.toThrow('Execution context was destroyed.');
            expect(snapshots()).toBe(3);
            // Other failures are not retried.
            cdp.mockClear();
            failures = [new Error('Browser page returned no snapshot')];
            await expect(h.run({ action: 'press', key: 'Enter' }, opened.tab)).rejects.toThrow('no snapshot');
            expect(snapshots()).toBe(1);
        } finally { await h.manager.dispose(); }
    });
    it('disables the native navigation gate before a replacement control turn enables it', async () => {
        const h = harness();
        try {
            const opened = await h.run({ action: 'open', url: 'https://fixture.test/' });
            const gate = vi.mocked(h.views[0].setNavigationGate!);
            gate.mockClear();
            await h.run({ action: 'select', tab: opened.tab! }, undefined, 'replacement');
            expect(gate.mock.calls.map(([enabled]) => enabled)).toEqual([false, true]);
        } finally { await h.manager.dispose(); }
    });
    it.each(['electron', 'webview2'] as const)('injects the cursor overlay through the %s host only while the setting is on', async engine => {
        const h = harness(undefined, undefined, false, engine);
        const creates = vi.spyOn(h.manager['options'].hosts[engine], 'create');
        try {
            const opened = await h.run({ action: 'open', url: 'https://fixture.test/' });
            expect(creates).toHaveBeenCalledOnce();
            const cdp = vi.mocked(h.views[0].cdp!);
            const overlay = () => cdp.mock.calls.map(([, params]) => String(params?.expression ?? ''))
                .filter(expression => expression.includes('__cocCursorOverlay')).map(expression => /"op":"(\w+)"/.exec(expression)![1]);
            await h.run({ action: 'press', key: 'Enter' }, opened.tab);
            expect(overlay()).toEqual([]);
            const press = (cursorOverlayEnabled?: boolean) => h.manager.executeControl(1, { id: 'r', workspaceId: 'w', processId: 'p',
                selectedTab: opened.tab, command: { action: 'press', key: 'Enter' }, ...(cursorOverlayEnabled ? { cursorOverlayEnabled } : {}) });
            await press(true);
            expect(overlay()).toEqual(['key']);
            const keyDown = cdp.mock.calls.findLastIndex(([method, params]) => method === 'Input.dispatchKeyEvent' && params?.type === 'keyDown');
            const drawn = cdp.mock.calls.findIndex(([, params]) => String(params?.expression ?? '').includes('__cocCursorOverlay'));
            expect(drawn).toBeLessThan(keyDown);
            await press();
            expect(overlay()).toEqual(['key', 'remove']);
        } finally {
            creates.mockRestore();
            await h.manager.dispose();
        }
    });
    it.each(['finish', 'close'] as const)('removes the drawn cursor at once on turn %s and redraws on the next turn', async end => {
        const h = harness();
        try {
            const opened = await h.run({ action: 'open', url: 'https://fixture.test/' });
            const cdp = vi.mocked(h.views[0].cdp!);
            const overlay = () => cdp.mock.calls.map(([, params]) => String(params?.expression ?? ''))
                .filter(expression => expression.includes('__cocCursorOverlay')).map(expression => /"op":"(\w+)"/.exec(expression)![1]);
            const press = (turnId: string) => h.manager.executeControl(1, { id: 'r', workspaceId: 'w', processId: 'p', turnId,
                selectedTab: opened.tab, cursorOverlayEnabled: true, command: { action: 'press', key: 'Enter' } });
            await press('t1');
            expect(overlay()).toEqual(['key']);
            // The toolbar Stop cancels the turn and finishes it through the same path.
            if (end === 'finish') h.manager.finishControl(1, 't1');
            else await h.manager.close(1, opened.tab!.slice(3));
            expect(overlay()).toEqual(['key', 'remove']);
            if (end === 'close') return;
            h.manager.finishControl(1, 't1');
            expect(overlay()).toEqual(['key', 'remove']);
            await press('t2');
            expect(overlay()).toEqual(['key', 'remove', 'key']);
        } finally {
            await h.manager.dispose();
        }
    });
    it.each(['electron', 'webview2'] as const)('removes the drawn cursor through the %s host when the setting turns off, with no further command', async engine => {
        const h = harness(undefined, undefined, false, engine);
        const creates = vi.spyOn(h.manager['options'].hosts[engine], 'create');
        const exec = (ownerId: number, command: BrowserCommand, selectedTab?: string) => h.manager.executeControl(ownerId,
            { id: `r${ownerId}`, workspaceId: 'w', processId: `p${ownerId}`, turnId: `t${ownerId}`, cursorOverlayEnabled: true, command, selectedTab });
        try {
            const mine = await exec(1, { action: 'open', url: 'https://fixture.test/' });
            const theirs = await exec(2, { action: 'open', url: 'https://fixture.test/' });
            expect(creates).toHaveBeenCalledTimes(2);
            const ops = (view: BrowserHostedView) => vi.mocked(view.cdp!).mock.calls.map(([, params]) => String(params?.expression ?? ''))
                .filter(expression => expression.includes('__cocCursorOverlay')).map(expression => /"op":"(\w+)"/.exec(expression)![1]);
            await exec(1, { action: 'press', key: 'Enter' }, mine.tab);
            await exec(2, { action: 'press', key: 'Enter' }, theirs.tab);
            expect([ops(h.views[0]), ops(h.views[1])]).toEqual([['key'], ['key']]);
            // Another workspace scope of the same window is left alone.
            h.manager.removeCursors(1, 'other');
            expect(ops(h.views[0])).toEqual(['key']);
            h.manager.removeCursors(1, 'w');
            expect([ops(h.views[0]), ops(h.views[1])]).toEqual([['key', 'remove'], ['key']]);
            expect(() => h.manager.removeCursors(1, '')).toThrow('Invalid browser workspace scope');
            // The next command of the turn carries the setting off and draws nothing.
            await h.manager.executeControl(1, { id: 'r', workspaceId: 'w', processId: 'p1', turnId: 't1', command: { action: 'press', key: 'Enter' }, selectedTab: mine.tab });
            expect(ops(h.views[0])).toEqual(['key', 'remove']);
        } finally {
            creates.mockRestore();
            await h.manager.dispose();
        }
    });
    it('draws no cursor for actions without input, even with the setting on', async () => {
        const h = harness();
        const exec = (command: BrowserCommand, selectedTab?: string) => h.manager.executeControl(1,
            { id: 'r', workspaceId: 'w', processId: 'p', turnId: 't', cursorOverlayEnabled: true, command, selectedTab });
        try {
            const opened = await exec({ action: 'open', url: 'https://fixture.test/' });
            const cdp = vi.mocked(h.views[0].cdp!);
            const original = cdp.getMockImplementation()!;
            cdp.mockImplementation(async (method, params, session) => {
                if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0 } };
                if (method === 'Page.captureScreenshot') return { data: 'fixture==' };
                return original(method, params, session);
            });
            for (const command of [{ action: 'tabs' }, { action: 'snapshot' }, { action: 'read' }, { action: 'eval', js: '42' },
                { action: 'wait', ms: 1 }, { action: 'navigate', direction: 'reload' }, { action: 'screenshot' }] as BrowserCommand[]) {
                await exec(command, opened.tab);
            }
            expect(cdp.mock.calls.some(([, params]) => String(params?.expression ?? '').includes('__cocCursorOverlay'))).toBe(false);
            await exec({ action: 'press', key: 'Enter' }, opened.tab);
            expect(cdp.mock.calls.some(([, params]) => String(params?.expression ?? '').includes('__cocCursorOverlay'))).toBe(true);
        } finally {
            await h.manager.dispose();
        }
    });
    it('routes rich paste through native focus and the clipboard without clicking or selecting all', async () => {
        const clipboard = { isEmpty: async () => true, write: vi.fn(async () => {}) };
        const h = harness(undefined, clipboard);
        const configure = vi.spyOn(BrowserControlPage.prototype, 'configureFrames').mockResolvedValue();
        const paste = vi.spyOn(BrowserControlPage.prototype, 'pasteHtml').mockImplementation(async (_ref, write) => {
            expect(h.views[0].focus).toHaveBeenCalledOnce();
            write();
        });
        try {
            const opened = await h.run({ action: 'open', url: 'https://fixture.test/' });
            await h.manager.executeControl(1, { id: 'paste', workspaceId: 'w', processId: 'p',
                framesEnabled: true, richPasteEnabled: true, selectedTab: opened.tab,
                command: { action: 'paste_html', ref: 'e1', html: '<b>Synthetic</b>', text: 'Synthetic' } });
            expect(paste).toHaveBeenCalledOnce();
            expect(clipboard.write).toHaveBeenCalledExactlyOnceWith({ html: '<b>Synthetic</b>', text: 'Synthetic' });
            expect(vi.mocked(h.views[0].cdp!).mock.calls.some(([method]) => method.startsWith('Input.'))).toBe(false);
        } finally {
            configure.mockRestore();
            paste.mockRestore();
            await h.manager.dispose();
        }
    });
    it('focuses an embedded view before keyboard input but not for reads', async () => {
        const h = harness();
        try {
            const opened = await h.run({ action: 'open', url: 'https://fixture.test/' });
            const view = h.views[0];
            const order: string[] = [];
            vi.mocked(view.focus).mockImplementation(() => { order.push('focus'); });
            const cdp = vi.mocked(view.cdp!);
            const original = cdp.getMockImplementation()!;
            cdp.mockImplementation(async (method, params, session) => {
                if (method === 'Input.dispatchKeyEvent') order.push(String(params?.type));
                return original(method, params, session);
            });
            await h.run({ action: 'read' }, opened.tab);
            expect(order).toEqual([]);
            await h.run({ action: 'press', key: 'Control+v' }, opened.tab);
            expect(order).toEqual(['focus', 'keyDown', 'keyUp']);
        } finally {
            await h.manager.dispose();
        }
    });

    it.each(['failure', 'abort'] as const)('does not dispatch input after focus %s', async outcome => {
        const h = harness();
        try {
            const opened = await h.run({ action: 'open', url: 'https://fixture.test/' });
            const controller = new AbortController();
            const error = new Error('Synthetic focus unavailable');
            vi.mocked(h.views[0].focus).mockImplementation(() => {
                if (outcome === 'failure') throw error;
                controller.abort(error);
            });
            const cdp = vi.mocked(h.views[0].cdp!);
            cdp.mockClear();
            await expect(h.run({ action: 'press', key: 'x' }, opened.tab, 'p', controller.signal)).rejects.toThrow(error.message);
            expect(cdp.mock.calls.some(([method]) => method.startsWith('Input.'))).toBe(false);
        } finally {
            await h.manager.dispose();
        }
    });

    it('lets concurrent conversations alternate a shared tab without marking the displaced conversation finished', async () => {
        const h = harness();
        const opened = await h.run({ action: 'open', url: 'https://fixture.test/' }, undefined, 'conversation-a');
        await h.run({ action: 'select', tab: opened.tab! }, undefined, 'conversation-b');
        await expect(h.run({ action: 'read' }, opened.tab, 'conversation-a')).resolves.toMatchObject({ text: '# Fixture\n\nContent' });
        await expect(h.run({ action: 'read' }, opened.tab, 'conversation-b')).resolves.toMatchObject({ text: '# Fixture\n\nContent' });
        await h.manager.dispose();
    });

    it('does not navigate a newly opened redirected tab twice', async () => {
        const h = harness('https://fixture.test/destination');
        const opened = await h.run({ action: 'open', url: 'https://fixture.test/start' });
        expect(opened.url).toBe('https://fixture.test/destination');
        expect(h.views[0].navigate).not.toHaveBeenCalled();
        await h.manager.dispose();
    });

    it('returns a separate full interactive baseline for subtree and all snapshots', async () => {
        const h = harness();
        const opened = await h.run({ action: 'open', url: 'https://fixture.test/' });
        const displayed = [{ ref: 'e1', role: 'heading', name: 'Subtree', depth: 0 }];
        const interactive = [...displayed, { ref: 'e2', role: 'button', name: 'Elsewhere', depth: 0 }];
        const cdp = vi.mocked(h.views[0].cdp!);
        for (const command of [{ action: 'snapshot', ref: 'e1' }, { action: 'snapshot', all: true }] as BrowserCommand[]) {
            cdp.mockResolvedValueOnce({ result: { value: { title: 'Fixture', url: 'https://fixture.test/', elements: displayed, nextRef: 3 } } })
                .mockResolvedValueOnce({ result: { value: { title: 'Fixture', url: 'https://fixture.test/', elements: interactive, nextRef: 3 } } });
            const result = await h.run(command, opened.tab);
            expect(result.elements).toEqual(displayed);
            expect(result.interactiveElements).toEqual(interactive);
        }
        await h.manager.dispose();
    });

    it('transport-pages full markdown at the requested offset and reports its total length without a hint', async () => {
        const h = harness();
        const opened = await h.run({ action: 'open', url: 'https://fixture.test/' });
        const text = 'A'.repeat(8000) + 'B'.repeat(8000) + 'End';
        const cdp = vi.mocked(h.views[0].cdp!);
        cdp.mockImplementation(async (method, params) => {
            expect(method).toBe('Runtime.evaluate');
            const expression = String(params?.expression);
            expect(expression).toContain('"action":"read"');
            const offset = Number(expression.match(/"offset":(\d+)/)?.[1] ?? 0);
            return { result: { value: { text: text.slice(offset, offset + 8000), textTotal: text.length } } };
        });
        expect(await h.run({ action: 'read' }, opened.tab)).toMatchObject({ text: 'A'.repeat(8000), textTotal: 16003 });
        expect(await h.run({ action: 'read', offset: 8000 }, opened.tab)).toMatchObject({ text: 'B'.repeat(8000), textTotal: 16003 });
        expect(await h.run({ action: 'read', offset: 16000 }, opened.tab)).toMatchObject({ text: 'End', textTotal: 16003 });
        expect(await h.run({ action: 'read', offset: 17000 }, opened.tab)).toMatchObject({ text: '', textTotal: 16003 });
        await h.manager.dispose();
    });

    it.each([undefined, 'jpeg', 'png'] as const)('forwards screenshot format %s to the shared control page', async format => {
        const h = harness();
        const opened = await h.run({ action: 'open', url: 'https://fixture.test/' });
        const cdp = vi.mocked(h.views[0].cdp!);
        cdp.mockClear();
        cdp.mockResolvedValueOnce({ cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0 } })
            .mockResolvedValueOnce({ result: { value: { valueJson: '1', valueTruncated: false } } })
            .mockResolvedValueOnce({ result: { value: false } }) // no comment pins
            .mockResolvedValueOnce({ data: 'fixture==' });
        expect(await h.run({ action: 'screenshot', ...(format ? { format } : {}) }, opened.tab)).toMatchObject({
            tab: opened.tab, title: 'Fixture', url: 'https://fixture.test/',
            image: { data: 'fixture==', mimeType: format === 'png' ? 'image/png' : 'image/jpeg' },
        });
        expect(cdp.mock.calls.map(([method]) => method)).toEqual(['Page.getLayoutMetrics', 'Runtime.evaluate', 'Runtime.evaluate', 'Page.captureScreenshot']);
        expect(cdp).toHaveBeenLastCalledWith('Page.captureScreenshot', {
            format: format ?? 'jpeg', ...(format === 'png' ? {} : { quality: 75 }), captureBeyondViewport: true,
            clip: { x: 0, y: 0, width: 800, height: 600, scale: 1 },
        });
        await h.manager.dispose();
    });

    it('includes real engine popup URL views in their opener workspace, focuses them and rejects calls when closed', async () => {
        const h = harness();
        await h.manager.open(1, 'opener', 'https://fixture.test/', 'w');
        const popup = {
            ...h.views[0], focus: vi.fn(), close: vi.fn(),
            snapshot: () => ({ ...h.views[0].snapshot(), viewId: 'popup', url: 'https://fixture.test/popup' }),
        };
        h.sinks[0].controlPopoutOpened!('popup', popup);
        expect((await h.run({ action: 'tabs' })).tabs?.map(tab => tab.id)).toEqual(['t1:opener', 't1:popup']);
        await h.run({ action: 'select', tab: 't1:popup' });
        expect(popup.focus).toHaveBeenCalledOnce();
        await expect(h.manager.executeControl(3, { id: 'r', workspaceId: 'other', processId: 'p', command: { action: 'select', tab: 't1:popup' } })).rejects.toThrow('not found');
        const waiting = h.run({ action: 'wait', ms: 30_000 }, 't1:popup');
        h.sinks[0].controlPopoutClosed!('popup');
        await expect(waiting).rejects.toThrow('popout closed');
        expect((await h.run({ action: 'tabs' })).tabs?.map(tab => tab.id)).toEqual(['t1:opener']);
        await h.manager.dispose();
    });
    it('lists workspace URL tabs across owners/popouts, never files, other workspaces or another clone with the same workspace id', async () => {
        const h = harness();
        await h.manager.open(1, 'one', 'https://fixture.test/', 'w');
        await h.manager.open(2, 'two', 'https://popout.test/', 'w');
        await h.manager.open(3, 'other', 'https://other.test/', 'other');
        h.manager.bindControlScope(4, 'w', 'remote:server:w');
        await h.manager.open(4, 'remote', 'https://remote.test/', 'remote:server:w');
        const directory = mkdtempSync(path.join(process.cwd(), '.browser-control-fixture-'));
        try {
            const fixture = path.join(directory, 'preview.html');
            writeFileSync(fixture, '<h1>Preview</h1>');
            expect(await h.manager.openSource(1, 'file', { kind: 'file', path: fixture }, 'w')).toMatchObject({ ok: true });
            expect((await h.run({ action: 'tabs' })).tabs?.map(tab => tab.id)).toEqual(['t1:one', 't2:two']);
            await expect(h.run({ action: 'select', tab: 't1:file' })).rejects.toThrow('not found');
        } finally { rmSync(directory, { recursive: true, force: true }); }
        await expect(h.run({ action: 'select', tab: 't3:other' })).rejects.toThrow('not found');
        await expect(h.run({ action: 'select', tab: 't4:remote' })).rejects.toThrow('not found');
        await expect(h.manager.executeControl(3, { id: 'r', workspaceId: 'w', processId: 'p', command: { action: 'tabs' } })).rejects.toThrow('scope changed');
        await h.manager.dispose();
    });

    it('opens normal tabs, reveals with the conversation owner, uses server-provided selection and gives select tab precedence', async () => {
        const h = harness();
        const first = await h.run({ action: 'open', url: 'https://fixture.test/' });
        expect(first.tab).toMatch(/^t1:browser-/);
        expect(h.send).toHaveBeenCalledWith(1, BROWSER_CONTROL_REVEAL_CHANNEL, expect.objectContaining({ workspaceId: 'w', processId: 'p' }));
        const second = await h.run({ action: 'open', url: 'https://fixture.test/two' }, first.tab);
        expect(second.tab).toBe(first.tab);
        expect(h.views).toHaveLength(1);
        const separate = await h.run({ action: 'open', url: 'https://fixture.test/', newTab: true }, first.tab, 'q');
        expect(separate.tab).not.toBe(first.tab);
        expect(h.views).toHaveLength(2);
        const snapshot = await h.run({ action: 'snapshot' }, first.tab);
        expect(snapshot.tab).toBe(first.tab);
        await expect(h.run({ action: 'snapshot', tab: first.tab }, separate.tab)).rejects.toThrow('unexpected parameter tab');
        await expect(h.run({ action: 'open', url: 'https://fixture.test/', tab: first.tab }, separate.tab)).rejects.toThrow('unexpected parameter tab');
        const selected = await h.run({ action: 'select', tab: separate.tab! }, first.tab, 'q');
        expect(selected.tab).toBe(separate.tab);
        expect((await h.run({ action: 'read' }, first.tab)).text).toBe('# Fixture\n\nContent');
        expect(await h.run({ action: 'eval', js: '42' }, first.tab)).toMatchObject({ valueJson: '42', valueTruncated: false });
        // No manager-owned conversation selection; absent server state fails closed.
        await expect(h.run({ action: 'snapshot' })).rejects.toThrow('No browser tab selected');
        await h.manager.dispose();
    });

    it('routes same-workspace selection to its owning window and rejects closed/stale tabs', async () => {
        const h = harness();
        await h.manager.open(2, 'popout', 'https://fixture.test/', 'w');
        await h.run({ action: 'select', tab: 't2:popout' });
        expect(h.send).toHaveBeenCalledWith(2, BROWSER_CONTROL_REVEAL_CHANNEL, expect.objectContaining({ viewId: 'popout' }));
        await h.manager.close(2, 'popout');
        await expect(h.run({ action: 'snapshot' }, 't2:popout')).rejects.toThrow('not found');
        const replacement = await h.run({ action: 'open', url: 'https://fixture.test/' }, 't2:popout');
        expect(replacement.tab).not.toBe('t2:popout');
        await expect(h.run({ action: 'select', tab: 't2:popout' }, replacement.tab)).rejects.toThrow('not found');
        await h.manager.dispose();
    });

    it('keeps serving a retained background scope after the window selects another workspace, isolated per routing ref', async () => {
        const h = harness();
        const exec = (workspaceId: string, command: BrowserCommand, routingRef?: string, selectedTab?: string) =>
            h.manager.executeControl(1, { id: 'r', workspaceId, processId: 'p', command, selectedTab }, undefined, routingRef);
        const opened = await h.run({ action: 'open', url: 'https://fixture.test/' });
        await h.manager.open(1, 'b-tab', 'https://b.test/', 'b');
        h.manager.bindControlScope(4, 'w', 'remote:server:w');
        await h.manager.open(4, 'remote', 'https://remote.test/', 'remote:server:w');
        h.manager.retainControlScope(1, 'w', 'w');
        h.manager.bindControlScope(1, 'b', 'b');
        h.send.mockClear();
        expect(h.manager.controlSessionKey(1, 'w', 'w')).toBe('w');
        expect(h.manager.controlSessionKey(1, 'b')).toBe('b');
        // Foreground-only routing (no ref) no longer reaches the background workspace.
        await expect(exec('w', { action: 'tabs' })).rejects.toThrow('scope changed');
        expect((await exec('w', { action: 'tabs' }, 'w')).tabs?.map(tab => tab.id)).toEqual([opened.tab]);
        expect((await exec('b', { action: 'tabs' })).tabs?.map(tab => tab.id)).toEqual(['t1:b-tab']);
        await expect(exec('w', { action: 'read' }, 'w', opened.tab)).resolves.toMatchObject({ text: '# Fixture\n\nContent' });
        expect(h.send).toHaveBeenCalledWith(1, BROWSER_CONTROL_REVEAL_CHANNEL, expect.objectContaining({ workspaceId: 'w', routingRef: 'w', background: true }));
        // Never another workspace's or another clone's tabs, even with a retained ref.
        await expect(exec('w', { action: 'select', tab: 't1:b-tab' }, 'w')).rejects.toThrow('not found');
        await expect(exec('w', { action: 'select', tab: 't4:remote' }, 'w')).rejects.toThrow('not found');
        await expect(exec('b', { action: 'tabs' }, 'w')).rejects.toThrow('scope changed');
        await expect(exec('w', { action: 'tabs' }, 'remote:server:w')).rejects.toThrow('scope changed');
        // Foreground reveals stay unflagged.
        h.send.mockClear();
        await exec('b', { action: 'select', tab: 't1:b-tab' });
        expect(h.send).toHaveBeenCalledWith(1, BROWSER_CONTROL_REVEAL_CHANNEL, expect.not.objectContaining({ background: true }));
        h.manager.retainControlScope(1, 'w', null);
        await expect(exec('w', { action: 'tabs' }, 'w')).rejects.toThrow('scope changed');
        h.manager.retainControlScope(1, 'w', 'w');
        h.manager.bindControlScope(1, null, null);
        expect(h.manager.retainedSessionKeys(1).size).toBe(0);
        await h.manager.dispose();
    });

    it('drives a background tab without focus, using hidden layout and CDP focus emulation until a foreground command', async () => {
        const clipboard = { isEmpty: async () => true, write: vi.fn(async () => {}) };
        const h = harness(undefined, clipboard);
        const configure = vi.spyOn(BrowserControlPage.prototype, 'configureFrames').mockResolvedValue();
        const exec = (command: BrowserCommand, routingRef: string | undefined, selectedTab: string, extra = {}) =>
            h.manager.executeControl(1, { id: 'r', workspaceId: 'w', processId: 'p', command, selectedTab, ...extra }, undefined, routingRef);
        try {
            const opened = await h.run({ action: 'open', url: 'https://fixture.test/' });
            const view = h.views[0];
            const order: string[] = [];
            view.setBackgroundControl = vi.fn(enabled => { order.push(`layout:${enabled}`); });
            const cdp = vi.mocked(view.cdp!);
            const original = cdp.getMockImplementation()!;
            cdp.mockImplementation(async (method, params, session) => {
                if (method === 'Emulation.setFocusEmulationEnabled') order.push(`emulate:${params?.enabled}`);
                if (method === 'Input.dispatchKeyEvent') order.push(String(params?.type));
                return original(method, params, session);
            });
            h.manager.retainControlScope(1, 'w', 'w');
            h.manager.bindControlScope(1, 'b', 'b');
            h.send.mockClear();
            await exec({ action: 'press', key: 'x' }, 'w', opened.tab!);
            expect(view.focus).not.toHaveBeenCalled();
            expect(order).toEqual(['layout:true', 'emulate:true', 'keyDown', 'keyUp']);
            expect(h.send).toHaveBeenCalledWith(1, 'coc-desktop:browser-control-activity', expect.objectContaining({ viewId: view.snapshot().viewId, active: true, background: true }));
            // Emulation is enabled once per background stretch.
            order.length = 0;
            await exec({ action: 'press', key: 'y' }, 'w', opened.tab!);
            expect(order).toEqual(['layout:true', 'keyDown', 'keyUp']);
            // Native rich paste needs real focus, so a background turn never attempts it.
            await expect(exec({ action: 'paste_html', ref: 'e1', html: '<b>x</b>', text: 'x' }, 'w', opened.tab!,
                { framesEnabled: true, richPasteEnabled: true })).rejects.toThrow('foreground-required');
            expect(clipboard.write).not.toHaveBeenCalled();
            expect(view.focus).not.toHaveBeenCalled();
            // Back in the foreground, the next command restores normal layout, real focus and no emulation.
            h.manager.bindControlScope(1, 'w', 'w');
            order.length = 0;
            h.send.mockClear();
            await exec({ action: 'press', key: 'z' }, 'w', opened.tab!);
            expect(order).toEqual(['layout:false', 'emulate:false', 'keyDown', 'keyUp']);
            expect(view.focus).toHaveBeenCalledOnce();
            expect(h.send).toHaveBeenCalledWith(1, 'coc-desktop:browser-control-activity', expect.not.objectContaining({ background: true }));
        } finally {
            configure.mockRestore();
            await h.manager.dispose();
        }
    });

    describe('hidden targets in the foreground scope', () => {
        const rect = { x: 0, y: 0, width: 800, height: 600 };
        const setup = () => {
            const clipboard = { isEmpty: async () => true, write: vi.fn(async () => {}) };
            const h = harness(undefined, clipboard);
            const exec = (command: BrowserCommand, selectedTab: string | undefined, placement?: BrowserControlPlacement, extra = {}) =>
                h.manager.executeControl(1, { id: 'r', workspaceId: 'w', processId: 'p', command, selectedTab, ...extra }, undefined, undefined, undefined, placement);
            const reveals = () => h.send.mock.calls.filter(([, channel]) => channel === BROWSER_CONTROL_REVEAL_CHANNEL).map(([, , payload]) => payload);
            return { h, clipboard, exec, reveals };
        };

        it('runs a same-workspace action on an off-screen tab unseen, keeps the selection, and shows it only on explicit watch', async () => {
            const { h, clipboard, exec, reveals } = setup();
            const configure = vi.spyOn(BrowserControlPage.prototype, 'configureFrames').mockResolvedValue();
            try {
                // A first tab has nothing to follow, so it shows; it counts as shown until the SPA places it.
                const opened = await exec({ action: 'open', url: 'https://fixture.test/' }, undefined, { hiddenTargets: true });
                const viewId = opened.tab!.slice(3);
                expect(reveals().at(-1)).not.toHaveProperty('background');
                const view = h.views[0];
                view.setBackgroundControl = vi.fn();
                await exec({ action: 'press', key: 'a' }, opened.tab, { hiddenTargets: true });
                expect(view.focus).toHaveBeenCalledOnce();
                await h.manager.bounds(1, viewId, rect);
                // The user selects another tab: the SPA reports the guest off screen.
                await h.manager.bounds(1, viewId, null);
                vi.mocked(view.focus).mockClear();
                h.send.mockClear();
                await exec({ action: 'press', key: 'b' }, opened.tab, { hiddenTargets: true });
                expect(view.focus).not.toHaveBeenCalled();
                expect(view.setBackgroundControl).toHaveBeenLastCalledWith(true);
                expect(vi.mocked(view.cdp!)).toHaveBeenCalledWith('Emulation.setFocusEmulationEnabled', { enabled: true });
                expect(reveals()).toEqual([expect.objectContaining({ viewId, background: true })]);
                expect(h.send).toHaveBeenCalledWith(1, 'coc-desktop:browser-control-activity', expect.objectContaining({ viewId, active: true, background: true }));
                // Screen-only work fails before dispatch so the SPA can wait for an explicit switch back.
                await expect(exec({ action: 'paste_html', ref: 'e1', html: '<b>x</b>', text: 'x' }, opened.tab, { hiddenTargets: true },
                    { framesEnabled: true, richPasteEnabled: true })).rejects.toThrow('foreground-required: rich paste needs the browser tab on screen');
                expect(clipboard.write).not.toHaveBeenCalled();
                expect(view.focus).not.toHaveBeenCalled();
                // Watch: the user asked to see it, so it shows, takes focus and leaves hidden layout; later actions follow it.
                h.send.mockClear();
                await exec({ action: 'press', key: 'c' }, opened.tab, { hiddenTargets: true, watch: true });
                expect(reveals()).toEqual([expect.not.objectContaining({ background: true })]);
                expect(view.focus).toHaveBeenCalledOnce();
                expect(view.setBackgroundControl).toHaveBeenLastCalledWith(false);
                await exec({ action: 'press', key: 'd' }, opened.tab, { hiddenTargets: true });
                expect(view.focus).toHaveBeenCalledTimes(2);
                // Switching away again goes back to unseen work.
                await h.manager.bounds(1, viewId, null);
                await exec({ action: 'press', key: 'e' }, opened.tab, { hiddenTargets: true });
                expect(view.focus).toHaveBeenCalledTimes(2);
            } finally {
                configure.mockRestore();
                await h.manager.dispose();
            }
        });

        it('keeps the old reveal-and-focus behaviour without the policy', async () => {
            const { h, exec, reveals } = setup();
            try {
                const opened = await exec({ action: 'open', url: 'https://fixture.test/' }, undefined);
                await h.manager.bounds(1, opened.tab!.slice(3), null);
                h.send.mockClear();
                await exec({ action: 'press', key: 'a' }, opened.tab);
                expect(reveals()).toEqual([expect.not.objectContaining({ background: true })]);
                expect(h.views[0].focus).toHaveBeenCalled();
            } finally {
                await h.manager.dispose();
            }
        });

        it('reveals an off-screen remembered tab in its owner window when another window routes the follow-up', async () => {
            const { h, exec, reveals } = setup();
            try {
                const opened = await exec({ action: 'open', url: 'https://fixture.test/' }, undefined, { hiddenTargets: true });
                const viewId = opened.tab!.slice(3);
                await h.manager.bounds(1, viewId, rect);
                // The owner window collapses its panel; window 2 shows the same workspace and routes the follow-up.
                await h.manager.bounds(1, viewId, null);
                h.send.mockClear();
                await h.manager.executeControl(2, { id: 'r', workspaceId: 'w', processId: 'p', command: { action: 'press', key: 'a' }, selectedTab: opened.tab },
                    undefined, undefined, undefined, { hiddenTargets: true });
                expect(reveals()).toEqual([expect.objectContaining({ viewId, routingOwnerId: 2 })]);
                expect(reveals()[0]).not.toHaveProperty('background');
                expect(h.send).toHaveBeenCalledWith(1, BROWSER_CONTROL_REVEAL_CHANNEL, expect.anything());
                expect(h.views[0].focus).toHaveBeenCalled();
            } finally {
                await h.manager.dispose();
            }
        });

        it('targets select and new tabs without moving the selection: new tabs follow the tab they open from', async () => {
            const { h, exec, reveals } = setup();
            try {
                const first = await exec({ action: 'open', url: 'https://fixture.test/' }, undefined, { hiddenTargets: true });
                await h.manager.bounds(1, first.tab!.slice(3), rect);
                // Watched opener: the new tab shows.
                h.send.mockClear();
                const shownChild = await exec({ action: 'open', url: 'https://fixture.test/2', newTab: true }, first.tab, { hiddenTargets: true });
                expect(reveals()).toEqual([expect.not.objectContaining({ background: true }), expect.not.objectContaining({ background: true })]);
                await h.manager.bounds(1, shownChild.tab!.slice(3), rect);
                await h.manager.bounds(1, first.tab!.slice(3), null);
                // Off-screen opener: the new tab is created unseen and stays the AI's target.
                h.send.mockClear();
                const hiddenChild = await exec({ action: 'open', url: 'https://fixture.test/3', newTab: true }, first.tab, { hiddenTargets: true });
                expect(hiddenChild.tab).not.toBe(first.tab);
                expect(reveals()).toEqual([
                    expect.objectContaining({ viewId: hiddenChild.tab!.slice(3), background: true }),
                    expect.objectContaining({ viewId: hiddenChild.tab!.slice(3), background: true }),
                ]);
                h.send.mockClear();
                await exec({ action: 'read' }, hiddenChild.tab, { hiddenTargets: true });
                expect(reveals()).toEqual([expect.objectContaining({ background: true })]);
                // Selecting an off-screen tab never selects it in the window.
                h.send.mockClear();
                const selected = await exec({ action: 'select', tab: first.tab! }, hiddenChild.tab, { hiddenTargets: true });
                expect(selected.tab).toBe(first.tab);
                expect(reveals()).toEqual([expect.objectContaining({ viewId: first.tab!.slice(3), background: true })]);
                // Selecting the tab the user is looking at stays a foreground reveal.
                h.send.mockClear();
                await exec({ action: 'select', tab: shownChild.tab! }, first.tab, { hiddenTargets: true });
                expect(reveals()).toEqual([expect.not.objectContaining({ background: true })]);
            } finally {
                await h.manager.dispose();
            }
        });

        it('opens page popups of an unseen AI-driven tab unseen, and ordinary popups as usual', async () => {
            const { h, exec } = setup();
            try {
                const opened = await exec({ action: 'open', url: 'https://fixture.test/' }, undefined, { hiddenTargets: true });
                const viewId = opened.tab!.slice(3);
                const newTabs = () => h.send.mock.calls.filter(([, channel]) => channel === BROWSER_VIEW_NEW_TAB_CHANNEL).map(([, , payload]) => payload);
                await h.manager.bounds(1, viewId, rect);
                h.sinks[0].newTab('https://fixture.test/popup');
                expect(newTabs().at(-1)).not.toHaveProperty('background');
                await h.manager.bounds(1, viewId, null);
                await exec({ action: 'read' }, opened.tab, { hiddenTargets: true });
                h.sinks[0].newTab('https://fixture.test/popup');
                expect(newTabs().at(-1)).toMatchObject({ openerViewId: viewId, background: true });
                // Once the turn ends, the tab's popups are ordinary again.
                h.manager.finishControl(1);
                h.sinks[0].newTab('https://fixture.test/popup');
                expect(newTabs().at(-1)).not.toHaveProperty('background');
            } finally {
                await h.manager.dispose();
            }
        });

        it('keeps retained background scopes unchanged and validates the placement policy', async () => {
            const { h, exec, reveals } = setup();
            try {
                const opened = await exec({ action: 'open', url: 'https://fixture.test/' }, undefined);
                await h.manager.bounds(1, opened.tab!.slice(3), rect);
                h.manager.retainControlScope(1, 'w', 'w');
                h.manager.bindControlScope(1, 'b', 'b');
                h.send.mockClear();
                // A retained scope stays background even when watch is asked from another workspace.
                await h.manager.executeControl(1, { id: 'r', workspaceId: 'w', processId: 'p', command: { action: 'read' }, selectedTab: opened.tab }, undefined, 'w', undefined, { hiddenTargets: true, watch: true });
                expect(reveals()).toEqual([expect.objectContaining({ background: true })]);
            } finally {
                await h.manager.dispose();
            }
            expect(validateBrowserControlPlacement(undefined)).toBeUndefined();
            expect(validateBrowserControlPlacement({ hiddenTargets: true, watch: false })).toEqual({ hiddenTargets: true, watch: false });
            for (const bad of [null, [], 'x', { hiddenTargets: 'yes' }, { other: true }]) expect(() => validateBrowserControlPlacement(bad)).toThrow('Invalid browser placement policy');
        });
    });

    it('drops hidden layout when a background turn finishes', async () => {
        const h = harness();
        try {
            const opened = await h.run({ action: 'open', url: 'https://fixture.test/' });
            const view = h.views[0];
            view.setBackgroundControl = vi.fn();
            h.manager.retainControlScope(1, 'w', 'w');
            h.manager.bindControlScope(1, 'b', 'b');
            await h.manager.executeControl(1, { id: 'r', workspaceId: 'w', processId: 'p', turnId: 't', command: { action: 'read' }, selectedTab: opened.tab }, undefined, 'w');
            expect(view.setBackgroundControl).toHaveBeenLastCalledWith(true);
            h.manager.finishControl(1, 't');
            await vi.waitFor(() => expect(view.setBackgroundControl).toHaveBeenLastCalledWith(false));
            expect(vi.mocked(view.cdp!)).toHaveBeenLastCalledWith('Emulation.setFocusEmulationEnabled', { enabled: false });
        } finally {
            await h.manager.dispose();
        }
    });

    it.each(['electron', 'webview2'] as const)('keeps drawing the AI cursor for a retained background scope through the %s host', async engine => {
        const h = harness(undefined, undefined, false, engine);
        const exec = (command: BrowserCommand, routingRef: string | undefined, selectedTab?: string) => h.manager.executeControl(1,
            { id: 'r', workspaceId: 'w', processId: 'p', turnId: 't', cursorOverlayEnabled: true, command, selectedTab }, undefined, routingRef);
        try {
            const opened = await exec({ action: 'open', url: 'https://fixture.test/' }, undefined);
            const view = h.views[0];
            view.setBackgroundControl = vi.fn();
            const cdp = vi.mocked(view.cdp!);
            const original = cdp.getMockImplementation()!;
            // The page reports where it drew, like a whole-page scroll resolving its own point.
            cdp.mockImplementation(async (method, params, session) => String(params?.expression ?? '').includes('__cocCursorOverlay')
                ? { result: { value: { x: 40, y: 50 } } } : original(method, params, session));
            const overlay = () => cdp.mock.calls.map(([, params]) => String(params?.expression ?? ''))
                .filter(expression => expression.includes('__cocCursorOverlay'));
            const ops = () => overlay().map(expression => /"op":"(\w+)"/.exec(expression)![1]);
            await exec({ action: 'press', key: 'Enter' }, undefined, opened.tab);
            expect(ops()).toEqual(['key']);
            // Switching the window to another workspace keeps the retained turn's cursor.
            h.manager.retainControlScope(1, 'w', 'w');
            h.manager.bindControlScope(1, 'b', 'b');
            h.manager.finishUnretainedControl(1);
            expect(ops()).toEqual(['key']);
            h.send.mockClear();
            vi.mocked(view.focus).mockClear();
            await exec({ action: 'press', key: 'Tab' }, 'w', opened.tab);
            await exec({ action: 'scroll', direction: 'down' }, 'w', opened.tab);
            expect(ops()).toEqual(['key', 'key', 'scroll']);
            expect(view.setBackgroundControl).toHaveBeenLastCalledWith(true);
            expect(view.focus).not.toHaveBeenCalled();
            expect(h.send).toHaveBeenCalledWith(1, 'coc-desktop:browser-control-activity', expect.objectContaining({ active: true, background: true }));
            // Back on screen, the next action continues from the spot the background turn left.
            h.manager.bindControlScope(1, 'w', 'w');
            await exec({ action: 'press', key: 'Enter' }, 'w', opened.tab);
            expect(ops()).toEqual(['key', 'key', 'scroll', 'key']);
            expect(overlay().at(-1)).toContain('"from":{"x":40,"y":50}');
            h.manager.finishControl(1, 't');
            expect(ops()).toEqual(['key', 'key', 'scroll', 'key', 'remove']);
        } finally {
            await h.manager.dispose();
        }
    });

    it('validates and bounds retained background scopes', async () => {
        const h = harness();
        expect(() => h.manager.retainControlScope(1, '', 'w')).toThrow(TypeError);
        expect(() => h.manager.retainControlScope(1, 'w', 42)).toThrow(TypeError);
        for (let i = 0; i < 64; i++) h.manager.retainControlScope(1, `ws-${i}`, `ws-${i}`);
        expect(() => h.manager.retainControlScope(1, 'ws-64', 'ws-64')).toThrow('Too many');
        h.manager.retainControlScope(1, 'ws-0', 'ws-0');
        expect(h.manager.retainedSessionKeys(1).size).toBe(64);
        await h.manager.dispose();
    });

    it('serializes navigation, snapshots and raw eval in one retained control queue', async () => {
        const h = harness();
        const first = await h.run({ action: 'open', url: 'https://fixture.test/' });
        await h.run({ action: 'navigate', direction: 'reload' }, first.tab);
        expect(h.views[0].nav).toHaveBeenCalledWith('reload');
        const controller = new AbortController();
        const waiting = h.run({ action: 'wait', ms: 30_000 }, first.tab, 'p', controller.signal);
        const evalResult = h.run({ action: 'eval', js: '42' }, first.tab);
        controller.abort(new Error('Stopped'));
        await expect(waiting).rejects.toThrow('Stopped');
        await expect(evalResult).resolves.toMatchObject({ valueJson: '42', valueTruncated: false });
        await h.manager.dispose();
    });
});

describe('agent-driven navigation approval gate', () => {
    const checks = (send: ReturnType<typeof vi.fn>) => send.mock.calls
        .filter(call => call[1] === BROWSER_CONTROL_NAVIGATION_CHECK_CHANNEL).map(call => ({ ownerId: call[0], ...call[2] }));

    it('holds the first load of a tab that open creates until the routing window allows it', async () => {
        const h = harness(undefined, undefined, true);
        try {
            const opened = h.manager.executeControl(1, { id: 'r', workspaceId: 'w', processId: 'p', turnId: 't', command: { action: 'open', url: 'https://new.test/a' } }, undefined, 'w');
            await vi.waitFor(() => expect(checks(h.send)).toHaveLength(1));
            const [check] = checks(h.send);
            expect(check).toMatchObject({ ownerId: 1, workspaceId: 'w', processId: 'p', turnId: 't', routingRef: 'w', url: 'https://new.test/a' });
            expect(h.loads).toEqual([]);
            // Only the routing window may answer.
            h.manager.decideNavigation(2, check.checkId, true);
            h.manager.decideNavigation(1, check.checkId, 'yes');
            await Promise.resolve();
            expect(h.loads).toEqual([]);
            h.manager.decideNavigation(1, check.checkId, true);
            await expect(opened).resolves.toMatchObject({ url: 'https://new.test/a' });
            expect(h.loads).toEqual(['https://new.test/a']);
        } finally {
            await h.manager.dispose();
        }
    });

    it('never asks for manual navigation, and asks for each agent-driven hop during an active turn', async () => {
        const h = harness(undefined, undefined, true);
        try {
            await h.manager.open(1, 'manual', 'https://manual.test/', 'w');
            expect(await h.manager.navigate(1, 'manual', 'https://elsewhere.test/')).toMatchObject({ ok: true });
            await vi.waitFor(() => expect(h.loads).toEqual(['https://manual.test/', 'https://elsewhere.test/']));
            expect(checks(h.send)).toEqual([]);
            // A command activates the tab for turn t; a click's navigation and its redirect hop are then held.
            await h.manager.executeControl(1, { id: 'r', workspaceId: 'w', processId: 'p', turnId: 't', command: { action: 'read' }, selectedTab: 't1:manual' }, undefined, 'w');
            const sink = h.sinks[0];
            const click = sink.navigationGate!('https://other.test/login');
            expect(click).toBeInstanceOf(Promise);
            const [first] = checks(h.send);
            expect(first.url).toBe('https://other.test/login');
            h.manager.decideNavigation(1, first.checkId, true);
            await expect(click).resolves.toBe(true);
            const redirect = sink.navigationGate!('https://sso.example.com/start');
            const second = checks(h.send)[1];
            h.manager.decideNavigation(1, second.checkId, false);
            await expect(redirect).resolves.toBe(false);
            // about:blank and data: never ask.
            expect(sink.navigationGate!('about:blank')).toBe(true);
            expect(sink.navigationGate!('data:text/html,x')).toBe(true);
            // After the turn finishes, navigation is manual again.
            h.manager.finishControl(1, 't');
            expect(sink.navigationGate!('https://later.test/')).toBe(true);
        } finally {
            await h.manager.dispose();
        }
    });

    it('tells engines without request holds when a turn gates a view, including the tab open creates', async () => {
        const h = harness(undefined, undefined, true);
        try {
            await h.manager.open(1, 'manual', 'https://manual.test/', 'w');
            expect(h.requests[0].navigationGate).toBeUndefined();
            await h.manager.executeControl(1, { id: 'r', workspaceId: 'w', processId: 'p', turnId: 't', command: { action: 'read' }, selectedTab: 't1:manual' }, undefined, 'w');
            await vi.waitFor(() => expect(h.views[0].setNavigationGate).toHaveBeenLastCalledWith(true));
            h.manager.finishControl(1, 't');
            await vi.waitFor(() => expect(h.views[0].setNavigationGate).toHaveBeenLastCalledWith(false));
            const opened = h.manager.executeControl(1, { id: 'r2', workspaceId: 'w', processId: 'p', turnId: 't2', command: { action: 'open', url: 'https://new.test/', newTab: true } }, undefined, 'w');
            await vi.waitFor(() => expect(checks(h.send)).toHaveLength(1));
            expect(h.requests[1].navigationGate).toBe(true);
            h.manager.decideNavigation(1, checks(h.send)[0].checkId, true);
            await opened;
            await vi.waitFor(() => expect(h.views[1].setNavigationGate).toHaveBeenLastCalledWith(true));
        } finally {
            await h.manager.dispose();
        }
    });

    it('denies a held navigation when its turn finishes or its tab closes, keeping the previous page', async () => {
        const h = harness(undefined, undefined, true);
        try {
            await h.manager.open(1, 'tab', 'https://start.test/', 'w');
            await vi.waitFor(() => expect(h.loads).toEqual(['https://start.test/']));
            await h.manager.executeControl(1, { id: 'r', workspaceId: 'w', processId: 'p', turnId: 't', command: { action: 'read' }, selectedTab: 't1:tab' }, undefined, 'w');
            const navigated = h.views[0].navigate('https://blocked.test/');
            await vi.waitFor(() => expect(checks(h.send)).toHaveLength(1));
            h.manager.finishControl(1, 't');
            await navigated;
            expect(h.views[0].snapshot().url).toBe('https://start.test/');
            await h.manager.executeControl(1, { id: 'r2', workspaceId: 'w', processId: 'p', turnId: 't2', command: { action: 'read' }, selectedTab: 't1:tab' }, undefined, 'w');
            const held = h.sinks[0].navigationGate!('https://closing.test/');
            await h.manager.close(1, 'tab');
            await expect(held).resolves.toBe(false);
            expect(h.loads).toEqual(['https://start.test/']);
        } finally {
            await h.manager.dispose();
        }
    });

    it('pauses the caller and per-view 60s deadlines of the conversation while a navigation is held', async () => {
        const h = harness(undefined, undefined, true);
        try {
            await h.manager.open(1, 'tab', 'https://start.test/', 'w');
            await vi.waitFor(() => expect(h.loads).toHaveLength(1));
            const release = vi.fn();
            const hold = vi.fn(() => release);
            const other = vi.fn(() => vi.fn());
            const opened = h.manager.executeControl(1, { id: 'r', workspaceId: 'w', processId: 'p', turnId: 't', command: { action: 'open', url: 'https://next.test/' }, selectedTab: 't1:tab' }, undefined, 'w', hold);
            const unrelated = h.manager.executeControl(1, { id: 'u', workspaceId: 'w', processId: 'q', command: { action: 'tabs' } }, undefined, 'w', other);
            await vi.waitFor(() => expect(checks(h.send)).toHaveLength(1));
            await unrelated;
            expect(hold).toHaveBeenCalledOnce();
            expect(other).not.toHaveBeenCalled();
            expect(release).not.toHaveBeenCalled();
            h.manager.decideNavigation(1, checks(h.send)[0].checkId, true);
            await expect(opened).resolves.toMatchObject({ url: 'https://next.test/' });
            expect(release).toHaveBeenCalledOnce();
        } finally {
            await h.manager.dispose();
        }
    });
});


describe('human takeover exact owner enforcement', () => {
    const request = (id: string, command: BrowserCommand, selectedTab?: string, processId = 'p') => ({ id, workspaceId: 'w', processId, turnId: processId + '-turn', command, selectedTab, humanTakeoverEnabled: true });
    const identity = (processId = 'p') => ({ workspaceId: 'w', processId, turnId: processId + '-turn', routingRef: 'w', status: 'agent' as const });
    it.each(['electron', 'webview2'] as const)('pauses across two %s tabs, validates unchanged work and rejects a conflicting conversation', async engine => {
        const h = harness();
        const stamp = vi.spyOn(BrowserControlPage.prototype, 'continuationStamp').mockResolvedValue('doc:1');
        try {
            await h.manager.open(1, 'one', 'https://fixture.test/', 'w', engine);
            await h.manager.open(1, 'two', 'https://fixture.test/', 'w', engine);
            for (const tab of ['t1:one', 't1:two']) await h.manager.executeControl(1, request(tab, { action: 'snapshot' }, tab));
            await h.manager.humanTakeover(1, identity(), 'take');
            const pending = h.manager.executeControl(1, request('read', { action: 'read' }, 't1:one'));
            const second = h.manager.executeControl(1, request('eval', { action: 'eval', js: '42' }, 't1:two'));
            await expect(h.manager.executeControl(1, request('conflict', { action: 'snapshot' }, 't1:one', 'other'))).rejects.toThrow('exclusive human');
            await expect(h.manager.humanTakeover(2, identity(), 'return')).rejects.toThrow('owner');
            await expect(h.manager.humanTakeover(1, { ...identity(), turnId: 'wrong' }, 'return')).rejects.toThrow('turn');
            await h.manager.humanTakeover(1, identity(), 'return', 'finished');
            expect(await pending).toMatchObject({ text: expect.any(String), handoffNote: 'finished' });
            expect(await second).toMatchObject({ valueJson: '42' });
        } finally { stamp.mockRestore(); await h.manager.dispose(); }
    });
    it.each(['take', 'request_human', 'stop'] as const)('removes the AI cursor right away on takeover %s', async action => {
        const h = harness();
        const stamp = vi.spyOn(BrowserControlPage.prototype, 'continuationStamp').mockResolvedValue('doc:1');
        try {
            const tab = (await h.manager.executeControl(1, request('open', { action: 'open', url: 'https://fixture.test/' }))).tab;
            const cdp = vi.mocked(h.views[0].cdp!);
            const overlay = () => cdp.mock.calls.map(([, params]) => String(params?.expression ?? ''))
                .filter(expression => expression.includes('__cocCursorOverlay')).map(expression => /"op":"(\w+)"/.exec(expression)![1]);
            const press = () => h.manager.executeControl(1, { ...request('press', { action: 'press', key: 'Enter' }, tab), cursorOverlayEnabled: true });
            await press();
            expect(overlay()).toEqual(['key']);
            if (action === 'stop') {
                await h.manager.humanTakeover(1, identity(), 'stop');
                expect(overlay()).toEqual(['key', 'remove']);
                return;
            }
            const help = action === 'request_human' ? h.manager.executeControl(1, request('help', { action: 'request_human', text: 'Sign in' }, tab)) : undefined;
            if (action === 'take') await h.manager.humanTakeover(1, identity(), 'take');
            await vi.waitFor(() => expect(overlay()).toEqual(['key', 'remove']));
            await h.manager.humanTakeover(1, identity(), 'return');
            await help;
            expect(overlay()).toEqual(['key', 'remove']);
            await press();
            expect(overlay()).toEqual(['key', 'remove', 'key']);
        } finally { stamp.mockRestore(); await h.manager.dispose(); }
    });
    it('agent initiation pauses immediately without reveal/focus and rejects changed page generations on Return', async () => {
        const h = harness(); let generation = 'doc:1';
        const stamp = vi.spyOn(BrowserControlPage.prototype, 'continuationStamp').mockImplementation(async () => generation);
        try {
            const tab = (await h.manager.executeControl(1, request('open', { action: 'open', url: 'https://fixture.test/' }))).tab;
            h.send.mockClear();
            const help = h.manager.executeControl(1, request('help', { action: 'request_human', text: 'Complete MFA' }, tab));
            const queued = h.manager.executeControl(1, request('click', { action: 'click', ref: 'e1' }, tab)).catch(error => error);
            await vi.waitFor(() => expect(h.send.mock.calls.some(([, channel, state]) => channel.includes('takeover-state') && state.status === 'human')).toBe(true));
            expect(h.send.mock.calls.some(([, channel]) => channel === BROWSER_CONTROL_REVEAL_CHANNEL)).toBe(false);
            generation = 'new-document:1';
            await h.manager.humanTakeover(1, identity(), 'return', 'MFA done');
            expect(await help).toMatchObject({ handoffNote: 'MFA done', elements: [] });
            expect((await queued).message).toContain('stale-action');
        } finally { stamp.mockRestore(); await h.manager.dispose(); }
    });
    it('keeps takeover across foreground scope changes with background control off and terminates on controlled-tab close', async () => {
        const h = harness(); const stamp = vi.spyOn(BrowserControlPage.prototype, 'continuationStamp').mockResolvedValue('doc:1');
        try {
            const tab = (await h.manager.executeControl(1, request('open', { action: 'open', url: 'https://fixture.test/' }))).tab!;
            await h.manager.humanTakeover(1, identity(), 'take');
            expect(h.manager.retainedSessionKeys(1)).toContain('w');
            h.manager.bindControlScope(1, 'other', 'other'); h.manager.finishUnretainedControl(1);
            const pending = h.manager.executeControl(1, request('pending', { action: 'snapshot' }, tab), undefined, 'w').catch(error => error);
            await h.manager.close(1, tab.slice(3));
            expect((await pending).message).toContain('tab closed');
        } finally { stamp.mockRestore(); await h.manager.dispose(); }
    });
    it('protects a manually opened tab during takeover and terminates the continuation on popup close', async () => {
        const h = harness(); const stamp = vi.spyOn(BrowserControlPage.prototype, 'continuationStamp').mockResolvedValue('doc:1');
        try {
            await h.manager.executeControl(1, request('open', { action: 'open', url: 'https://fixture.test/' }));
            await h.manager.humanTakeover(1, identity(), 'take');
            h.sinks[0].newTab('https://private.test/');
            const event = h.send.mock.calls.find(([, channel]) => channel === 'coc-desktop:browser-view-new-tab')?.[2];
            expect(event?.viewId).toBeTruthy();
            await h.manager.open(1, event.viewId, 'https://private.test/', 'w');
            await expect(h.manager.executeControl(1, request('conflict', { action: 'read' }, `t1:${event.viewId}`, 'other'))).rejects.toThrow('exclusive human');
            const pending = h.manager.executeControl(1, request('pending', { action: 'read' }, `t1:${event.viewId}`)).catch(error => error);
            await h.manager.close(1, event.viewId);
            expect((await pending).message).toContain('tab closed');
        } finally { stamp.mockRestore(); await h.manager.dispose(); }
    });
    it('validates server-queued actions against the pre-handoff document even when admitted after Return', async () => {
        const h = harness(); let generation = 'before';
        const stamp = vi.spyOn(BrowserControlPage.prototype, 'continuationStamp').mockImplementation(async () => generation);
        try {
            const tab = (await h.manager.executeControl(1, request('open', { action: 'open', url: 'https://fixture.test/' }))).tab;
            await h.manager.humanTakeover(1, identity(), 'take');
            generation = 'after'; await h.manager.humanTakeover(1, identity(), 'return');
            await expect(h.manager.executeControl(1, { ...request('queued', { action: 'navigate', direction: 'back' }, tab), validateAfterTakeover: true })).rejects.toThrow('stale-action');
            expect(h.views[0].nav).not.toHaveBeenCalled();
        } finally { stamp.mockRestore(); await h.manager.dispose(); }
    });

});
