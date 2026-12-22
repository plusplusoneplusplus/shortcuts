import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserCommand, BrowserControlRuntime } from '@plusplusoneplusplus/coc-shared/coc';
import { findChromium } from '../../../src/server/server-browser/chromium-executable';
import { ServerBrowser } from '../../../src/server/server-browser/server-browser';
import { ServerBrowserRuntime, serverBrowserChatKey } from '../../../src/server/server-browser/server-browser-runtime';

const desktop = (): BrowserControlRuntime => ({
    getEnabled: () => true,
    execute: vi.fn(async () => ({ title: 'desktop' })),
});

function installedChromium(): string | undefined {
    try { return findChromium(); } catch { return undefined; }
}

describe('ServerBrowserRuntime routing', () => {
    it('leaves commands to the desktop while the setting is off', async () => {
        const relay = desktop();
        const browser = new ServerBrowser({ executable: () => { throw new Error('must not start'); } });
        const runtime = new ServerBrowserRuntime(relay, browser, () => false);
        await expect(runtime.execute('ws', 'p', { action: 'tabs' })).resolves.toEqual({ title: 'desktop' });
        expect(relay.execute).toHaveBeenCalledWith('ws', 'p', { action: 'tabs' });
        expect(runtime.getGuidance()).toBeUndefined();
    });

    it('refuses outside pages, unsupported actions and look-only input without starting Chromium', async () => {
        const relay = desktop();
        const executable = vi.fn(() => { throw new Error('must not start'); });
        const runtime = new ServerBrowserRuntime(relay, new ServerBrowser({ executable }), () => true);
        const run = (command: BrowserCommand) => runtime.execute('ws', 'p', command);
        for (const url of ['https://outside.invalid/', 'http://192.168.1.4:3000/', 'file:///etc/passwd', 'http://localhost.example.com/']) {
            await expect(run({ action: 'open', url })).rejects.toThrow('opens only pages that machine serves');
        }
        await expect(run({ action: 'request_human', text: 'help' })).rejects.toThrow('not available');
        await expect(run({ action: 'snapshot' })).rejects.toThrow('No browser tab selected');
        await expect(run({ action: 'tabs' })).resolves.toEqual({ tabs: [] });
        await expect(runtime.execute('ws', 'p', { action: 'open', url: 'http://localhost/' }, undefined, undefined, undefined, undefined, false)).rejects.toThrow('demo-no-input');
        expect(executable).not.toHaveBeenCalled();
        expect(relay.execute).not.toHaveBeenCalled();
    });

    it('reports a missing or broken Chromium and can try again', async () => {
        let error = 'No Chrome or Chromium found';
        const runtime = new ServerBrowserRuntime(desktop(), new ServerBrowser({ executable: () => { throw new Error(error); } }), () => true);
        const open = () => runtime.execute('ws', 'p', { action: 'open', url: 'http://localhost:1/' });
        await expect(open()).rejects.toThrow(error);
        error = 'second attempt';
        await expect(open()).rejects.toThrow(error);
    });
});

// Chromium is not installed on every test machine; the runtime's own error path is covered above.
describe.skipIf(!installedChromium())('ServerBrowserRuntime with Chromium', () => {
    let server: http.Server;
    let base: string;
    let browser: ServerBrowser;
    let runtime: ServerBrowserRuntime;
    let selected: string | undefined;

    const run = async (command: BrowserCommand, processId = 'p') => {
        const result = await runtime.execute('ws', processId, command, processId === 'p' ? selected : undefined);
        if (processId === 'p' && result.tab) selected = result.tab;
        return result;
    };
    const ref = async (name: string) => {
        const element = (await run({ action: 'snapshot' })).elements!.find(element => element.name.includes(name));
        expect(element, name).toBeDefined();
        return element!.ref;
    };

    beforeAll(async () => {
        server = http.createServer((request, response) => {
            const pages: Record<string, string> = {
                '/': `<title>Home</title><h1>Home</h1><a href="/second">Second page</a><a href="https://outside.invalid/">Outside</a><a href="/redirect">Redirect out</a>
                    <a href="/second" target="_blank">New window</a>
                    <input aria-label="Name" oninput="out.textContent='Hello '+this.value"><p id="out"></p>
                    <button onclick="document.cookie='seen=1'; alert('hi'); out.textContent='Alerted '+confirm('sure?')">Alert</button>`,
                '/late': `<title>Late</title><button onclick="setTimeout(() => { location.href = 'https://outside.invalid/' }, 300)">Leave later</button>
                    <a href="/second">Second page</a><form action="/second"><input aria-label="Search"></form><form action="https://outside.invalid/"><input aria-label="Send out"></form>`,
                '/second': '<title>Second</title><h1>Second page</h1><p>cookies: <span id="c"></span></p><script>c.textContent=document.cookie||"none"</script>',
            };
            // Slower than the wait for a navigation to begin.
            if (request.url === '/redirect') { setTimeout(() => response.writeHead(302, { location: 'https://outside.invalid/' }).end(), 150); return; }
            const page = pages[request.url!.replace(/\?.*/, '')];
            response.writeHead(page ? 200 : 404, { 'content-type': 'text/html' }).end(page ?? 'missing');
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));

    beforeEach(() => {
        selected = undefined;
        // Containers and CI runners usually cannot run Chromium's sandbox; the product never passes this.
        browser = new ServerBrowser({ args: ['--no-sandbox'] });
        runtime = new ServerBrowserRuntime(desktop(), browser, () => true);
    });
    afterEach(() => browser.stop());

    it('opens, reads, types, clicks and goes back', async () => {
        const opened = await run({ action: 'open', url: `${base}/` });
        expect(opened).toMatchObject({ title: 'Home', url: `${base}/` });
        await run({ action: 'type', ref: await ref('Name'), text: 'Ada' });
        expect((await run({ action: 'read' })).text).toContain('Hello Ada');
        expect(await run({ action: 'click', ref: await ref('Second page') })).toMatchObject({ title: 'Second', url: `${base}/second` });
        expect(await run({ action: 'navigate', direction: 'back' })).toMatchObject({ title: 'Home' });
        await expect(run({ action: 'navigate', direction: 'back' })).rejects.toThrow('No page to go back to');
        const { image } = await run({ action: 'screenshot' });
        expect(Buffer.from(image!.data, 'base64').subarray(0, 2).toString('hex')).toBe('ffd8');
        expect((await run({ action: 'tabs' })).tabs).toEqual([{ id: selected, title: 'Home', url: `${base}/`, engine: 'chromium' }]);
    });

    it('keeps the page when a link or redirect leads outside, and says so', async () => {
        await run({ action: 'open', url: `${base}/` });
        for (const link of ['Outside', 'Redirect out']) {
            await expect(run({ action: 'click', ref: await ref(link) })).rejects.toThrow('Blocked: https://outside.invalid/');
            expect(await run({ action: 'snapshot' })).toMatchObject({ title: 'Home', url: `${base}/` });
        }
        await expect(run({ action: 'open', url: `${base}/redirect` })).rejects.toThrow('Blocked: https://outside.invalid/');
        await expect(run({ action: 'open', url: 'http://127.0.0.1:1/' })).rejects.toThrow('Could not open http://127.0.0.1:1/');
    });

    it('mentions a page blocked after its command ended in the next one, without failing it', async () => {
        await run({ action: 'open', url: `${base}/second` });
        const next: [string, () => Promise<BrowserCommand>, string][] = [
            ['click', async () => ({ action: 'click', ref: await ref('Second page') }), 'Second'],
            ['form submit', async () => ({ action: 'type', ref: await ref('Search'), text: 'a', submit: true }), 'Second'],
            ['key press', async () => ({ action: 'press', key: 'Tab' }), 'Late'],
            ['back', async () => ({ action: 'navigate', direction: 'back' }), 'Second'],
            ['reload', async () => ({ action: 'navigate', direction: 'reload' }), 'Late'],
            ['snapshot', async () => ({ action: 'snapshot' }), 'Late'],
        ];
        for (const [name, command, title] of next) {
            await run({ action: 'open', url: `${base}/late` });
            const prepared = await command();
            expect(await run({ action: 'click', ref: await ref('Leave later') }), name).not.toHaveProperty('lateBlock');
            const tab = browser.currentTabs(serverBrowserChatKey('ws', 'p'))[0];
            await vi.waitFor(() => expect(tab).toHaveProperty('blockedUrl', 'https://outside.invalid/'), { timeout: 5000 });
            expect(await run(prepared), name).toMatchObject({ title, lateBlock: expect.stringContaining('Blocked: https://outside.invalid/') });
            expect(await run({ action: 'snapshot' }), name).not.toHaveProperty('lateBlock');
        }
        // What the command itself sends outside still fails it.
        await run({ action: 'open', url: `${base}/late` });
        await expect(run({ action: 'type', ref: await ref('Send out'), text: 'a', submit: true })).rejects.toThrow('Blocked: https://outside.invalid/');
    });

    it('answers dialogs and lists popups as tabs', async () => {
        await run({ action: 'open', url: `${base}/` });
        await run({ action: 'click', ref: await ref('Alert') });
        expect((await run({ action: 'read' })).text).toContain('Alerted false');
        await run({ action: 'click', ref: await ref('New window') });
        await vi.waitFor(async () => expect((await run({ action: 'tabs' })).tabs!.map(tab => tab.title)).toEqual(['Home', 'Second']), { timeout: 5000 });
    });

    it('keeps chats apart and forgets a deleted chat', async () => {
        await run({ action: 'open', url: `${base}/` });
        await run({ action: 'click', ref: await ref('Alert') });
        expect((await run({ action: 'open', url: `${base}/second`, newTab: true })).title).toBe('Second');
        expect((await run({ action: 'read' })).text).toContain('seen=1');
        const other = await runtime.execute('ws', 'other', { action: 'open', url: `${base}/second` });
        expect((await runtime.execute('ws', 'other', { action: 'read' }, other.tab)).text).toContain('none');
        await expect(runtime.execute('ws', 'other', { action: 'select', tab: selected })).rejects.toThrow('Browser tab not found');
        await browser.closeChat(serverBrowserChatKey('ws', 'p'));
        expect((await run({ action: 'tabs' })).tabs).toEqual([]);
        expect((await runtime.execute('ws', 'other', { action: 'tabs' })).tabs).toHaveLength(1);
    });

    it('stops when idle and starts again for the next page', async () => {
        browser = new ServerBrowser({ args: ['--no-sandbox'], idleStopMs: 1500 });
        runtime = new ServerBrowserRuntime(desktop(), browser, () => true);
        await run({ action: 'open', url: `${base}/` });
        await vi.waitFor(() => expect(browser.running).toBe(false), { timeout: 10_000, interval: 100 });
        expect((await run({ action: 'open', url: `${base}/second` })).title).toBe('Second');
    });

    it('never stops during a command that outlasts the idle time', async () => {
        browser = new ServerBrowser({ args: ['--no-sandbox'], idleStopMs: 50 });
        runtime = new ServerBrowserRuntime(desktop(), browser, () => true);
        expect((await runtime.execute('ws', 'p', { action: 'open', url: `${base}/` })).title).toBe('Home');
        await vi.waitFor(() => expect(browser.running).toBe(false), { timeout: 10_000 });
    });

    // On a busy Windows machine Chromium's helpers outlive it like this; the stand-in for that is a shell script.
    it.skipIf(process.platform === 'win32')('does not wait for helpers that outlive Chromium when it stops or crashes', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-chromium-test-'));
        const executable = path.join(dir, 'chromium');
        const pid = path.join(dir, 'pid');
        fs.writeFileSync(executable, `#!/bin/sh\nsleep 20 &\necho $$ > '${pid}'\nexec '${findChromium()}' "$@"\n`, { mode: 0o755 });
        const start = (idleStopMs?: number) => {
            browser = new ServerBrowser({ executable: () => executable, args: ['--no-sandbox'], idleStopMs });
            runtime = new ServerBrowserRuntime(desktop(), browser, () => true);
        };
        start(1500);
        await run({ action: 'open', url: `${base}/` });
        await vi.waitFor(() => expect(browser.running).toBe(false), { timeout: 8000 });
        expect((await run({ action: 'open', url: `${base}/second` })).title).toBe('Second');

        await browser.stop();
        start();
        const waiting = (await browser.openTab('other')).cdp('Runtime.evaluate', { expression: 'new Promise(() => {})', awaitPromise: true });
        // Not `Browser.crash`, which takes seconds to end Chromium on some machines.
        process.kill(Number(fs.readFileSync(pid, 'utf8')), 'SIGKILL');
        await expect(waiting).rejects.toThrow('Chromium stopped (SIGKILL)');
        expect(browser.running).toBe(false);
        expect((await run({ action: 'open', url: `${base}/second` })).title).toBe('Second');
        await browser.stop();
        fs.rmSync(dir, { recursive: true });
    });

    it('gives a command that arrives while the browser stops a new one', async () => {
        await run({ action: 'open', url: `${base}/` });
        const stopped = browser.stop();
        expect((await run({ action: 'open', url: `${base}/second` })).title).toBe('Second');
        await stopped;
        expect(browser.running).toBe(true);
    });
});
