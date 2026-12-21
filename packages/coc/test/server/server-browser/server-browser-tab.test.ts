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
