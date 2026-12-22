import { expect, it, vi } from 'vitest';
import type { ChromiumProcess } from '../../../src/server/server-browser/chromium-process';
import { ServerBrowserTab } from '../../../src/server/server-browser/server-browser-tab';

it('never shows a new popup without an address while Chromium has no history entry for it yet', async () => {
    const popup = 'http://localhost:3000/popup';
    let entry = { id: 1, url: '', title: '' };
    const send = async (method: string) => (method === 'Page.getNavigationHistory' ? { currentIndex: 0, entries: [entry] } : {});
    const states: { url: string; title: string }[] = [];
    const tab: ServerBrowserTab = new ServerBrowserTab({ send } as unknown as ChromiumProcess, 'page', 'session', () => {
        const { url, title } = tab.state();
        states.push({ url, title });
    });

    expect(await tab.refresh()).toEqual({ url: 'about:blank', title: '' });
    tab.receive('Page.frameNavigated', { frame: { id: 'page', url: popup } }, 'session');
    await vi.waitFor(() => expect(states).toEqual([{ url: popup, title: '' }]));

    entry = { id: 2, url: popup, title: 'Popup page' };
    tab.receive('Page.frameStoppedLoading', { frameId: 'page' }, 'session');
    await vi.waitFor(() => expect(states.at(-1)).toEqual({ url: popup, title: 'Popup page' }));
});

it('reports a blocked page however late the redirect to it comes', async () => {
    const send = vi.fn(async (method: string) => (method === 'Page.getNavigationHistory' ? { currentIndex: 0, entries: [{ id: 1, url: 'http://localhost:3000/', title: 'Home' }] } : {}));
    const tab = new ServerBrowserTab({ send } as unknown as ChromiumProcess, 'page', 'session');
    tab.receive('Page.frameStartedLoading', { frameId: 'page' }, 'session');
    const ready = tab.waitForControlReady(new AbortController().signal);
    const settled = vi.fn();
    ready.then(settled, settled);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(settled).not.toHaveBeenCalled();
    tab.receive('Fetch.requestPaused', { requestId: 'r', frameId: 'page', request: { url: 'https://outside.invalid/' } }, 'session');
    tab.receive('Page.frameStoppedLoading', { frameId: 'page' }, 'session');
    await expect(ready).rejects.toThrow('Blocked: https://outside.invalid/');
    expect(send).toHaveBeenCalledWith('Fetch.failRequest', { requestId: 'r', errorReason: 'Aborted' }, 'session');
});

it('reports a blocked page when Chromium is slow to say that the click started it', async () => {
    const send = vi.fn(async (method: string) => {
        if (method === 'Runtime.evaluate') {
            // Chromium reports what the click started before it answers a later command.
            await new Promise(resolve => setTimeout(resolve, 200));
            tab.receive('Page.frameStartedLoading', { frameId: 'page' }, 'session');
            setTimeout(() => {
                tab.receive('Fetch.requestPaused', { requestId: 'r', frameId: 'page', request: { url: 'https://outside.invalid/' } }, 'session');
                tab.receive('Page.frameStoppedLoading', { frameId: 'page' }, 'session');
            }, 50);
        }
        return method === 'Page.getNavigationHistory' ? { currentIndex: 0, entries: [{ id: 1, url: 'http://localhost:3000/', title: 'Home' }] } : {};
    });
    const tab = new ServerBrowserTab({ send } as unknown as ChromiumProcess, 'page', 'session');
    await expect(tab.waitForControlReady(new AbortController().signal)).rejects.toThrow('Blocked: https://outside.invalid/');
});
