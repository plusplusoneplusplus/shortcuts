/** The browser that coc-server runs, seen from this server; the whole path runs in rust-front-server-browser.conformance.test.ts. */
import { describe, expect, it, vi } from 'vitest';
import { FrontServerBrowser, serverBrowserFrontRegistration } from '../../../src/server/server-browser/front-server-browser';
import { ServerBrowserRuntime } from '../../../src/server/server-browser/server-browser-runtime';

function browser(answer: object = {}) {
    const settings = { enabled: true, sharing: false, apps: false };
    const channel = {
        call: vi.fn(async () => null), upgrade: vi.fn(),
        stream: vi.fn(async (_store: string, _op: string, _body: unknown, onLine: (line: unknown) => void) => { onLine(answer); }),
    };
    return { settings, channel, front: new FrontServerBrowser(() => ({ ...settings }), channel as never) };
}
const store = { getProcess: async (id: string) => {
    if (id === 'broken') {throw new Error('no store');}
    return ({ p: { id, workingDirectory: '/work', metadata: { workspaceId: 'w' } }, done: { id, metadata: { workspaceId: 'w', threadResolution: { resolved: true } } } }[id]) as never;
}, getWorkspaces: async () => [{ id: 'w', name: 'w', rootPath: '/repo' }] };

describe('front server browser', () => {
    it('streams the settings, and again after a change', () => {
        const { front, settings } = browser();
        const lines: unknown[] = [];
        const stop = serverBrowserFrontRegistration({ serverBrowser: front, store, dataDir: '/data' }).streams!['browser-updates']({}, line => lines.push(line))!;
        settings.sharing = true;
        front.syncEnabled();
        stop();
        front.syncEnabled();
        expect(lines).toEqual([{ enabled: true, sharing: false, apps: false }, { enabled: true, sharing: true, apps: false }]);
    });

    it('leaves commands to the desktop while the setting is off', async () => {
        const { front, channel } = browser();
        const desktop = { getEnabled: () => true, execute: vi.fn(async () => ({ title: 'desktop' })) };
        const runtime = new ServerBrowserRuntime(desktop, front, () => false);
        await expect(runtime.execute('ws', 'p', { action: 'tabs' })).resolves.toEqual({ title: 'desktop' });
        expect(desktop.execute).toHaveBeenCalledWith('ws', 'p', { action: 'tabs' });
        expect(runtime.getGuidance()).toBeUndefined();
        expect(channel.stream).not.toHaveBeenCalled();
    });

    it('knows which chats may be watched, and where their app runs', async () => {
        const { front, settings } = browser();
        const known = serverBrowserFrontRegistration({ serverBrowser: front, store, dataDir: '/data' }).queries!['browser-chat'];
        await expect(known({ workspaceId: 'w', processId: 'p' })).resolves.toEqual({ known: true, done: false, folder: '/work', dataDir: '/data', settings });
        await expect(known({ workspaceId: 'w', processId: 'done' })).resolves.toEqual({ known: true, done: true, folder: '/repo', dataDir: '/data', settings });
        for (const chat of [{ workspaceId: 'x', processId: 'p' }, { workspaceId: 'w', processId: 'q' }, { workspaceId: 'w', processId: 'broken' }]) {
            await expect(known(chat)).resolves.toEqual({ known: false, settings });
        }
        await expect(known({ workspaceId: 'w' })).resolves.toBeUndefined();
    });

    it('runs only commands that are allowed, and answers with what coc-server says', async () => {
        const run = (front: FrontServerBrowser, enabled = true, inputAllowed = true) => new ServerBrowserRuntime({ getEnabled: () => enabled, execute: vi.fn() }, front, () => true)
            .execute('w', 'p', { action: 'click', ref: 'e1' }, 'tab', undefined, undefined, undefined, inputAllowed);
        const good = browser({ answer: '{"tab":"tab"}' });
        await expect(run(good.front, false)).rejects.toThrow('Browser control is disabled');
        await expect(run(good.front, true, false)).rejects.toThrow('demo-no-input');
        expect(good.channel.stream).not.toHaveBeenCalled();
        await expect(run(good.front)).resolves.toEqual({ tab: 'tab' });
        expect(JSON.parse((good.channel.stream.mock.calls[0][2] as { request: string }).request)).toEqual({ workspaceId: 'w', processId: 'p', command: { action: 'click', ref: 'e1' }, selectedTab: 'tab' });
        await expect(run(browser({ error: 'No element' }).front)).rejects.toThrow('No element');
        await expect(new ServerBrowserRuntime({ getEnabled: () => true, execute: vi.fn() }, good.front, () => true).runApp('w', 'p', { action: 'output' })).resolves.toEqual({ tab: 'tab' });
        expect(good.channel.stream.mock.calls.at(-1)!.slice(0, 3)).toEqual(['server_browser', 'app', { request: '{"workspaceId":"w","processId":"p","args":{"action":"output"}}' }]);
        await good.front.closeChat('w', 'p');
        expect(good.channel.call).toHaveBeenCalledWith('server_browser', 'close-chat', { workspaceId: 'w', processId: 'p' });
    });
});
