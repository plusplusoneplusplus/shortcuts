import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { BrowserStreamClientMessage, BrowserStreamCookie, BrowserStreamServerMessage, BrowserStreamTab } from '@plusplusoneplusplus/coc-shared/coc';
import { BrowserStreamServer } from '../../../src/server/server-browser/browser-stream-server';
import { findChromium } from '../../../src/server/server-browser/chromium-executable';
import { ServerBrowser } from '../../../src/server/server-browser/server-browser';
import { ServerBrowserRuntime } from '../../../src/server/server-browser/server-browser-runtime';

const SECRET = '0123456789abcdef0123456789abcdef';
const eventually = <T>(check: () => T, timeout = 10_000) => vi.waitFor(check, { timeout, interval: 20 });
const START_MS = 30_000;

/** Makes a throwaway certificate; null where Chromium or openssl is missing. */
function testCertificate(): { key: Buffer; cert: Buffer } | null {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-shared-sign-in-'));
    try {
        findChromium();
        const [key, cert] = [path.join(dir, 'key.pem'), path.join(dir, 'cert.pem')];
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=example.test'], { stdio: 'ignore' });
        return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
    } catch { return null; } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const certificate = testCertificate();

const cookie = (name: string, extra: Partial<BrowserStreamCookie> = {}): BrowserStreamCookie => ({ name, value: 'yes', domain: 'example.test', path: '/', secure: true, httpOnly: true, sameSite: 'Lax', ...extra });

class Viewer {
    tabs?: BrowserStreamTab[];
    errors: string[] = [];
    shared: string[] = [];
    readonly socket: WebSocket;
    constructor(url: string) {
        this.socket = new WebSocket(`${url}/ws/browser?workspaceId=ws&processId=p`);
        this.socket.on('message', (data: Buffer, binary) => {
            if (binary) return;
            const message = JSON.parse(String(data)) as BrowserStreamServerMessage;
            if (message.type === 'tabs') this.tabs = message.tabs;
            else if (message.type === 'shared') this.shared.push(message.tab);
            else this.errors.push(message.message);
        });
    }
    send(message: BrowserStreamClientMessage): void { this.socket.send(JSON.stringify(message)); }
    signedIn(): BrowserStreamTab[] { return (this.tabs ?? []).filter(tab => tab.signedIn); }
}

describe.skipIf(!certificate)('a sign-in shared with the server browser', () => {
    let site: https.Server;
    let local: http.Server;
    let streams: http.Server;
    let browser: ServerBrowser;
    let stream: BrowserStreamServer;
    let sharing: boolean;
    let url: string;
    let localUrl: string;
    const listen = (server: http.Server | https.Server) => new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
    const start = async (limits = {}) => {
        stream = new BrowserStreamServer({ getProcess: async (id: string) => ({ id, metadata: { workspaceId: 'ws' } }) as never }, browser, () => true, () => true, () => sharing, limits);
        streams = http.createServer().on('upgrade', (request, socket, head) => stream.handleUpgrade(request, socket, head));
        url = `ws://127.0.0.1:${await listen(streams)}`;
    };
    const connect = async () => {
        const viewer = new Viewer(url);
        await eventually(() => expect(viewer.tabs).toBeDefined());
        return viewer;
    };
    const share = (viewer: Viewer, cookies = [cookie('sid')], page = 'https://example.test/') => viewer.send({ type: 'share', key: SECRET, tab: 'local-view', url: page, cookies });
    const agent = () => new ServerBrowserRuntime({ getEnabled: () => true } as never, browser, () => true);

    beforeEach(async () => {
        sharing = true;
        site = https.createServer(certificate!, (request, response) => {
            response.setHeader('Content-Type', 'text/html');
            const names = (request.headers.cookie ?? '').split('; ').map(pair => pair.split('=')[0]).filter(Boolean).sort();
            response.end(`<title>${request.headers.host}: ${names.join(' ') || 'signed out'}</title>`);
        });
        local = http.createServer((_request, response) => {
            response.setHeader('Content-Type', 'text/html');
            response.end('<title>Local app</title>');
        });
        localUrl = `http://localhost:${await listen(local)}/`;
        browser = new ServerBrowser({ args: ['--no-sandbox', '--no-proxy-server', '--ignore-certificate-errors', `--host-resolver-rules=MAP *.test 127.0.0.1:${await listen(site)}`] });
    });
    afterEach(async () => {
        stream.closeAll();
        await browser.stop();
        for (const server of [site, local, streams]) server.close();
    });

    it('opens the site signed in, only for the viewer that shared it and never for the agent', async () => {
        await start();
        const [viewer, stranger] = [await connect(), await connect()];
        share(viewer, [cookie('sid'), cookie('__Host-strict', { sameSite: 'Strict' }), cookie('wide', { domain: '.example.test', sameSite: 'None' }), cookie('foreign', { domain: 'other.test' })]);
        await eventually(() => expect(viewer.shared).toEqual(['local-view']), START_MS);
        await eventually(() => expect(viewer.signedIn()).toMatchObject([{ title: 'example.test: __Host-strict sid wide', url: 'https://example.test/', signedIn: ['example.test'] }]));
        const [{ id }] = viewer.signedIn();

        expect(await agent().execute('ws', 'p', { action: 'tabs' } as never)).toEqual({ tabs: [] });
        await expect(agent().execute('ws', 'p', { action: 'select', tab: id } as never)).rejects.toThrow('not found');
        await expect(agent().execute('ws', 'p', { action: 'open', url: 'https://example.test/' } as never)).rejects.toThrow('opens only pages');
        expect(stranger.tabs).toEqual([]);
        stranger.send({ type: 'resume', key: 'f'.repeat(32) });
        stranger.send({ type: 'navigate', tab: id, url: localUrl });

        // Host-only cookies stay on their host, and other sites stay closed.
        viewer.send({ type: 'navigate', tab: id, url: 'https://app.example.test/' });
        await eventually(() => expect(viewer.signedIn()[0].title).toBe('app.example.test: wide'));
        viewer.send({ type: 'navigate', tab: id, url: 'https://other.test/' });
        await eventually(() => expect(viewer.errors).toEqual([expect.stringContaining('opens only example.test')]));
        viewer.send({ type: 'navigate', tab: id, url: localUrl });
        await eventually(() => expect(viewer.signedIn()[0].title).toBe('Local app'));
        expect(stranger.tabs).toEqual([]);

        // The chat's own window has none of it.
        viewer.send({ type: 'open', tab: 'plain', url: 'https://example.test/' });
        await eventually(() => expect(viewer.errors.at(-1)).toContain('opens only pages that machine serves'));
    }, 60_000);

    it('is found again after a reconnect with its key, and is gone after Stop sharing', async () => {
        await start();
        const first = await connect();
        share(first);
        await eventually(() => expect(first.signedIn()).toHaveLength(1), START_MS);
        first.socket.close();
        const second = await connect();
        expect(second.signedIn()).toEqual([]);
        second.send({ type: 'resume', key: SECRET });
        await eventually(() => expect(second.signedIn()).toHaveLength(1));
        second.send({ type: 'stopSharing' });
        await eventually(() => expect(second.signedIn()).toEqual([]));
        const third = await connect();
        third.send({ type: 'resume', key: SECRET });
        share(third, [cookie('fresh')]);
        await eventually(() => expect(third.signedIn()).toMatchObject([{ title: 'example.test: fresh' }]));
    }, 60_000);

    it('ends some time after the last viewer left, at its time limit, and when the setting is turned off', async () => {
        await start({ unwatchedMs: 200 });
        const first = await connect();
        share(first);
        await eventually(() => expect(first.signedIn()).toHaveLength(1), START_MS);
        await new Promise(resolve => setTimeout(resolve, 400));
        expect(first.signedIn()).toHaveLength(1);
        first.socket.close();
        await new Promise(resolve => setTimeout(resolve, 600));
        const second = await connect();
        second.send({ type: 'resume', key: SECRET });
        share(second);
        await eventually(() => expect(second.shared).toHaveLength(1));
        await eventually(() => expect(second.signedIn()).toHaveLength(1));
        sharing = false;
        stream.syncEnabled();
        await eventually(() => expect(second.signedIn()).toEqual([]));
        stream.closeAll();
        streams.close();

        sharing = true;
        await start({ longestMs: 1500 });
        const third = await connect();
        share(third);
        await eventually(() => expect(third.shared).toHaveLength(1));
        await eventually(() => expect(third.signedIn()).toEqual([]));
    }, 60_000);

    it('opens nothing when sharing is stopped while the page is still opening', async () => {
        await start();
        const viewer = await connect();
        share(viewer);
        viewer.send({ type: 'stopSharing' });
        await eventually(() => expect(viewer.errors.at(-1)).toContain('stopped'), START_MS);
        await eventually(() => expect(viewer.signedIn()).toEqual([]));
        expect(viewer.shared).toEqual([]);
    }, 60_000);

    it('refuses while the setting is off, and what is not a sign-in for one https site', async () => {
        await start();
        const viewer = await connect();
        sharing = false;
        share(viewer);
        await eventually(() => expect(viewer.errors.at(-1)).toContain('turned off'));
        sharing = true;
        share(viewer, [cookie('foreign', { domain: 'other.test' })]);
        await eventually(() => expect(viewer.errors.at(-1)).toContain('no sign-in for example.test'));
        share(viewer, [cookie('sid')], 'http://example.test/');
        await eventually(() => expect(viewer.errors.at(-1)).toContain('Only an https site'));
        share(viewer, [cookie('sid', { domain: 'localhost' })], localUrl);
        await eventually(() => expect(viewer.errors).toHaveLength(4));
        expect(browser.running).toBe(false);
        expect(viewer.errors.join()).not.toContain('yes');
    });
});
