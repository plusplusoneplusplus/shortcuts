/**
 * The server's own browser, which coc-server runs: what agents' commands and
 * viewers get. The answers are kept as a snapshot. Runs with COC_CONFORMANCE_TARGET=rust-front where Chromium and
 * openssl are installed. Containers and CI runners usually cannot run
 * Chromium's sandbox, so a wrapper script turns it off; the product never does.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { findChromium } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import type { BrowserCommand } from '@plusplusoneplusplus/coc-shared/coc';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

type Message = Record<string, any>;

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');

/** A throwaway certificate; undefined without openssl. */
function certificate(): { key: Buffer; cert: Buffer } | undefined {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-browser-cert-'));
    try {
        const [key, cert] = [path.join(dir, 'key.pem'), path.join(dir, 'cert.pem')];
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=example.test'], { stdio: 'ignore' });
        return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
    } catch { return undefined; } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
function chromium(): string | undefined {
    try { return findChromium(); } catch { return undefined; }
}
const [tls, executable] = selected ? [certificate(), chromium()] : [];
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front'
    : process.platform === 'win32' ? 'the Chromium wrapper is a shell script'
        : !tls || !executable ? 'Chromium or openssl is missing' : rustFrontUnavailable();

const PAGES: Record<string, string> = {
    '/': `<title>Home</title><style>body{margin:0;height:2000px}</style><h1>Home 😀</h1><a href="/second">Second page</a> <a href="https://outside.invalid/">Outside</a> <a href="/redirect">Redirect out</a>
        <a href="/second" target="_blank">New window</a>
        <input aria-label="Name" oninput="out.textContent='Hello '+this.value"><p id="out"></p>
        <select aria-label="Color" onchange="out.textContent='Color '+this.value"><option>Red</option><option>Green</option><option>Blue</option></select>
        <button onclick="document.cookie='seen=1'; alert('hi'); out.textContent='Alerted '+confirm('sure?')">Alert</button>
        <button style="display:none">Hidden</button><button disabled>Off</button>`,
    '/late': '<title>Late</title><button onclick="setTimeout(() => { location.href = \'https://outside.invalid/\' }, 300)">Leave later</button><form action="/second"><input aria-label="Search"></form>',
    '/second': '<title>Second</title><h1>Second page</h1><p>cookies: <span id="c"></span></p><script>c.textContent=document.cookie||"none"</script>',
    '/frames': '<title>Frames</title><p>Outer</p><iframe name="same" src="/inner" width="300" height="200"></iframe><iframe name="other" src="//127.0.0.1:PORT/inner" width="300" height="200"></iframe><iframe src="/inner" style="display:none"></iframe>',
    '/inner': '<title>Inner</title><button onclick="this.textContent=\'Pressed\'">Press me</button><input aria-label="Inside" oninput="note.textContent=this.value"><p id="note"></p>',
    '/long': `<title>Long</title>${Array.from({ length: 900 }, (_, i) => `<p>Line ${i} é 😀</p><button>Button ${i} 😀</button>`).join('')}`,
    '/tall': '<title>Tall</title><style>body{margin:0;height:3000px} div{position:absolute;top:1200px;left:50px;width:80px;height:40px;background:#00c800}</style><div id="target" onclick="document.title=\'Clicked\'"></div>',
    '/form': `<title>Form</title><style>body{margin:0} button,input{position:absolute;left:0;width:100px;height:40px} button{top:0} input{top:50px} a{position:absolute;top:100px;height:40px}</style>
        <button onclick="document.title='Clicked'">Click</button><input oninput="document.title='Typed '+this.value"><a href="/second" target="_blank">Popup</a>`,
};

/** A viewer once the browser is on: the setting's answer comes before the browser has heard of it. */
async function admitted(server: Server): Promise<Viewer> {
    let viewer = server.view('viewer');
    await expect.poll(() => {
        if (viewer.closed === 4003) {viewer = server.view('viewer');}
        return viewer.tabs;
    }, { timeout: 60_000 }).toBeDefined();
    return viewer;
}

/** Width and height of a JPEG. */
function jpegSize(jpeg: Buffer): string {
    for (let at = 2; at < jpeg.length; at += 2 + jpeg.readUInt16BE(at + 2)) {
        if (jpeg[at + 1] >= 0xc0 && jpeg[at + 1] <= 0xc3) {return `${jpeg.readUInt16BE(at + 7)}x${jpeg.readUInt16BE(at + 5)}`;}
    }
    throw new Error('not a JPEG');
}
const pngSize = (png: Buffer) => `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;

class Viewer {
    /** Everything but the tab lists and frames. */
    readonly got: Message[] = [];
    readonly frames: { seq: number; size: string }[] = [];
    tabs: Message[] | undefined;
    closed: number | undefined;
    private readonly socket: WebSocket;

    constructor(front: string, processId: string) {
        this.socket = new WebSocket(`${front.replace('http', 'ws')}/ws/browser?workspaceId=ws&processId=${processId}`, { origin: front });
        this.socket.on('close', code => { this.closed = code; });
        this.socket.on('error', () => {});
        this.socket.on('message', (data: Buffer, binary) => {
            if (binary) {
                this.frames.push({ seq: data[0], size: jpegSize(data.subarray(1)) });
                this.send({ type: 'drawn' });
                return;
            }
            const message = JSON.parse(String(data)) as Message;
            if (message.type === 'tabs') {this.tabs = message.tabs;}
            else {this.got.push(message);}
        });
    }
    send(message: unknown): void { this.socket.send(typeof message === 'string' ? message : JSON.stringify(message)); }
    close(): void { this.socket.close(); }
    titles(): string[] | undefined { return this.tabs?.filter(tab => !tab.loading).map(tab => tab.title); }
    async shows(titles: string[]): Promise<Message[]> {
        await expect.poll(() => this.titles(), { timeout: 60_000 }).toEqual(titles);
        return this.tabs!;
    }
    /** The messages, once there are this many. */
    async has(count: number): Promise<Message[]> {
        await expect.poll(() => this.got.length, { timeout: 60_000, message: JSON.stringify(this.got).slice(0, 2000) }).toBeGreaterThanOrEqual(count);
        return this.got;
    }
    mouse(tab: string, x: number, y: number, events = ['move', 'down', 'up']): void {
        for (const event of events) {
            this.send({ type: 'input', tab, input: { kind: 'mouse', event, x: x / 400, y: y / 300, button: event === 'move' ? 'none' : 'left', buttons: event === 'down' ? 1 : 0, clicks: event === 'move' ? 0 : 1 } });
        }
    }
    key(tab: string, key: string, extra: Message = {}): void {
        for (const event of ['down', 'up']) {this.send({ type: 'input', tab, input: { kind: 'key', event, key, code: '', keyCode: key.toUpperCase().charCodeAt(0), ...extra } });}
    }
}

interface Server {
    run(command: BrowserCommand, options?: { chat?: string; tab?: string; stopAfter?: number; inputAllowed?: boolean }): Promise<Message>;
    closeChat(chat: string): Promise<unknown>;
    /** Runs the agent's `app_preview` tool. */
    app(args: Message, chat?: string): Promise<Message>;
    /** Marks a chat resolved. */
    resolve(chat: string): Promise<void>;
    dataDir: string;
    /** Where the chats work. */
    folder: string;
    view(chat: string): Viewer;
    configure(values: Message): Promise<void>;
    /** Ends Chromium as a crash does. */
    crash(): void;
    close(): Promise<void>;
}

async function start(browser: string): Promise<Server> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-browser-'));
    const portFile = path.join(dir, 'port');
    const front: RustFront = await startRustFront('127.0.0.1', {
        COC_BROWSER_PATH: browser,
        COC_BROWSER_CONTROL: portFile,
        NODE_OPTIONS: `--import=${pathToFileURL(path.join(__dirname, 'browser-control.mjs')).href}`,
    });
    const folder = path.join(dir, 'project');
    fs.mkdirSync(folder);
    const dbPath = path.join(front.dataDir, 'processes.db');
    const store = new SqliteProcessStore({ dbPath });
    for (const id of ['agent', 'viewer', 'comments', 'both', 'other', 'shared', 'app', 'app2']) {
        await store.addProcess({ id, type: 'chat', promptPreview: id, fullPrompt: id, status: 'completed', startTime: new Date(), workingDirectory: folder, metadata: { type: 'chat', workspaceId: 'ws' }, conversationTurns: [] } as unknown as AIProcess);
    }
    store.close();
    const post = async (body: object) => (await fetch(`http://127.0.0.1:${fs.readFileSync(portFile, 'utf8')}`, { method: 'POST', body: JSON.stringify(body) })).json() as Promise<Message>;
    const viewers: Viewer[] = [];
    return {
        run: (command, { chat = 'agent', tab, stopAfter, inputAllowed = true } = {}) => post({ args: ['ws', chat, command, tab, null, null, null, inputAllowed], stopAfter }),
        closeChat: chat => post({ closeChat: ['ws', chat] }),
        app: (args, chat = 'app') => post({ app: ['ws', chat, args] }),
        resolve: async chat => {
            const own = new SqliteProcessStore({ dbPath });
            await own.updateProcess(chat, { metadata: { type: 'chat', workspaceId: 'ws', threadResolution: { resolved: true, at: new Date().toISOString() } } as never });
            own.close();
        },
        dataDir: front.dataDir, folder,
        view: chat => {
            const viewer = new Viewer(front.url, chat);
            viewers.push(viewer);
            return viewer;
        },
        configure: async values => {
            const res = await fetch(`${front.url}/rpc/coc.v1.SettingService/UpdateSettings`, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: { kind: 'SETTING_SCOPE_KIND_SERVER' }, values }),
            });
            expect(res.status).toBe(200);
        },
        crash: () => { process.kill(Number(fs.readFileSync(`${portFile}.pid`, 'utf8')), 'SIGKILL'); },
        close: async () => {
            for (const viewer of viewers) {viewer.close();}
            await front.close();
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        },
    };
}

/** What happened, with made-up ids numbered in the order they first show, and pictures by their size. */
function normalized(value: unknown): unknown {
    const ids = new Map<string, string>();
    return JSON.parse(JSON.stringify(value, (key, field) => {
        if (key === 'dataUrl') {return pngSize(Buffer.from(String(field).split(',')[1], 'base64'));}
        if (key === 'data' && typeof field === 'string') {
            const picture = Buffer.from(field, 'base64');
            return picture[0] === 0xff ? jpegSize(picture) : pngSize(picture);
        }
        return field;
    }).replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|\b[0-9A-F]{32}\b/g, id => ids.get(id) ?? ids.set(id, `id-${ids.size}`).get(id)!));
}

describe.skipIf(why !== undefined)(`Rust front server browser${why ? ` [skipped: ${why}]` : ''}`, () => {
    const SECRET = '0123456789abcdef0123456789abcdef';
    let server: Server;
    let dir: string;
    let base: string;
    const sites: (http.Server | https.Server)[] = [];
    const listen = (server: http.Server | https.Server) => {
        sites.push(server);
        return new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
    };

    beforeAll(async () => {
        const local = await listen(http.createServer((request, response) => {
            // Slower than the wait for a navigation to begin.
            if (request.url === '/redirect') { setTimeout(() => response.writeHead(302, { location: 'https://outside.invalid/' }).end(), 150); return; }
            const page = PAGES[request.url!.replace(/\?.*/, '')]?.replace('PORT', String(local));
            response.writeHead(page ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' }).end(page ?? '<title>Missing</title>missing');
        }));
        base = `http://localhost:${local}`;
        const site = await listen(https.createServer(tls!, (request, response) => {
            const names = (request.headers.cookie ?? '').split('; ').map(pair => pair.split('=')[0]).filter(Boolean).sort();
            response.writeHead(200, { 'content-type': 'text/html' }).end(`<title>${request.headers.host}: ${names.join(' ') || 'signed out'}</title>`);
        }));
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-chromium-'));
        const browser = path.join(dir, 'chromium');
        fs.writeFileSync(browser, `#!/bin/sh\necho $$ > "$COC_BROWSER_CONTROL.pid"\nexec '${executable}' --no-sandbox --no-proxy-server --ignore-certificate-errors '--host-resolver-rules=MAP *.test 127.0.0.1:${site}' "$@"\n`, { mode: 0o755 });
        server = await start(browser);
    }, 180_000);
    afterAll(async () => {
        await server?.close();
        for (const site of sites) { site.closeAllConnections(); site.close(); }
        fs.rmSync(dir, { recursive: true, force: true });
    });

    /** What a snapshot keeps: elements by role and name, the start of a long text or list, and no reference numbers. */
    const brief = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (key, field) => {
        if (['ref', 'document', 'frame', 'nextOffset'].includes(key)) {return undefined;}
        if (Array.isArray(field) && field[0]?.role) {return [`${field.length} elements`, ...field.slice(0, 10).map((element: Message) => `${element.role} ${element.name}`)];}
        return typeof field === 'string' && field.length > 300 ? `${field.slice(0, 300)}... ${field.length} characters` : field;
    }).replaceAll(`:${new URL(base).port}`, ':PORT'));
    /** Runs a scenario; what it returns must match the snapshot. */
    async function logged(scenario: () => Promise<unknown>): Promise<any> {
        const seen = normalized(await scenario());
        expect(brief(seen)).toMatchSnapshot();
        return seen;
    }

    it('turns viewers away while the browser is off, and refuses unknown chats', async () => {
        const closed = await logged(async () => {
            const viewer = server.view('viewer');
            await expect.poll(() => viewer.closed).toBeDefined();
            const refused = await server.run({ action: 'tabs' });
            await server.configure({ 'browserControl.enabled': true, 'browserControl.serverBrowserEnabled': true, 'browserControl.shareSignInEnabled': true });
            const now = await admitted(server);
            await now.shows([]);
            const stranger = server.view('nobody');
            await expect.poll(() => stranger.closed).toBeDefined();
            now.send('null');
            now.send('no json');
            now.send({ type: 'input', tab: 'closed', input: { kind: 'text', text: 'x' } });
            now.send({ type: 'open', tab: 'v', url: 'https://outside.invalid/' });
            await now.has(1);
            const left = await now.shows([]);
            now.close();
            return [viewer.closed, refused, stranger.closed, now.got, left];
        });
        expect(closed[0]).toBe(4003);
        expect(closed[1]).toEqual({ error: 'Browser control is disabled' });
        expect(closed[2]).toBe(4001);
    }, 120_000);

    it('runs an agent\'s commands', async () => {
        const results = await logged(async () => {
            const out: Message[] = [];
            let tab: string | undefined;
            const run = async (command: BrowserCommand, options = {}) => {
                const answer = await server.run(command, { tab, ...options });
                tab = answer.value?.tab ?? tab;
                out.push(answer);
                return answer.value ?? answer;
            };
            const ref = async (name: string): Promise<string> => {
                const found = (await run({ action: 'snapshot' })).elements.find((element: Message) => element.name.includes(name));
                expect(found, name).toBeDefined();
                return found.ref;
            };
            await run({ action: 'open', url: 'https://outside.invalid/' });
            await run({ action: 'request_human', text: 'help' });
            await run({ action: 'snapshot' });
            await run({ action: 'open', url: `${base}/` }, { inputAllowed: false });
            await run({ action: 'open', url: `${base}/` });
            await run({ action: 'snapshot', all: true });
            await run({ action: 'type', ref: await ref('Name'), text: 'Ada "é" 😀' });
            await run({ action: 'read' });
            await run({ action: 'select_option', ref: await ref('Color'), value: 'Blue' });
            await run({ action: 'read' });
            await run({ action: 'click', ref: 'e999999' });
            await run({ action: 'eval', js: '({ a: 1, title: document.title, list: [1n, NaN] }).title' });
            await run({ action: 'eval', js: 'NaN' });
            await run({ action: 'eval', js: 'Promise.reject(new Error("no luck"))' });
            await run({ action: 'scroll', direction: 'down' });
            await run({ action: 'wait', ms: 300 });
            await run({ action: 'eval', js: 'scrollY > 0' });
            await run({ action: 'press', key: 'Hyper+a' });
            await run({ action: 'press', key: 'Home' });
            await run({ action: 'wait', text: 'Home' });
            await run({ action: 'screenshot' });
            await run({ action: 'screenshot', ref: await ref('Name'), format: 'png' });
            await run({ action: 'click', ref: await ref('Second page') });
            await run({ action: 'navigate', direction: 'back' });
            await run({ action: 'navigate', direction: 'back' });
            await run({ action: 'navigate', direction: 'forward' });
            await run({ action: 'navigate', direction: 'reload' });
            await run({ action: 'open', url: `${base}/` });
            await run({ action: 'click', ref: await ref('Alert') });
            await run({ action: 'read' });
            await run({ action: 'click', ref: await ref('Outside') });
            await run({ action: 'click', ref: await ref('Redirect out') });
            await run({ action: 'open', url: `${base}/redirect` });
            await run({ action: 'open', url: 'http://127.0.0.1:1/' });
            // Chromium's own error page takes the place of the last one a moment later.
            await new Promise(resolve => setTimeout(resolve, 500));
            await run({ action: 'open', url: `${base}/` });
            await run({ action: 'wait', ms: 20_000 }, { stopAfter: 300 });
            await run({ action: 'tabs' });
            // A page blocked after its command ended is mentioned in the next one.
            await run({ action: 'open', url: `${base}/late` });
            await run({ action: 'click', ref: await ref('Leave later') });
            await new Promise(resolve => setTimeout(resolve, 1500));
            await run({ action: 'snapshot' });
            await run({ action: 'type', ref: await ref('Search'), text: 'a', submit: true });
            await run({ action: 'open', url: `${base}/`, newTab: true });
            const first = tab;
            await run({ action: 'click', ref: await ref('New window') });
            await expect.poll(async () => (await server.run({ action: 'tabs' })).value.tabs.map((entry: Message) => entry.title), { timeout: 10_000 }).toEqual(['Second', 'Home', 'Second']);
            await run({ action: 'select', tab: 'none' });
            tab = first;
            // Another chat has cookies of its own, and does not see these tabs.
            const other = await server.run({ action: 'open', url: `${base}/second` }, { chat: 'other' });
            out.push(other, await server.run({ action: 'read' }, { chat: 'other', tab: other.value.tab }), await server.run({ action: 'select', tab }, { chat: 'other' }));
            out.push(await server.closeChat('agent') as Message);
            await run({ action: 'tabs' });
            return out;
        });
        const errors = results.map((answer: Message) => answer.error).filter(Boolean);
        expect(errors).toEqual([
            expect.stringContaining('opens only pages that machine serves'), 'request_human is not available in the server\'s browser', 'No browser tab selected; use tabs, select or open',
            'demo-no-input: ask the user before acting in the browser', expect.any(String), expect.stringContaining('no luck'), 'Unknown key modifier: Hyper', 'No page to go back to',
            ...Array(3).fill(expect.stringContaining('Blocked: https://outside.invalid/')), expect.stringContaining('Could not open http://127.0.0.1:1/'), 'stopped by the user',
            'Browser tab not found; use tabs, select or open', 'Browser tab not found; use tabs, select or open',
        ]);
        expect(results.filter((answer: Message) => answer.value?.lateBlock)).toHaveLength(1);
    }, 180_000);

    it('works in frames, also of another site, and reads long pages in parts', async () => {
        const results = await logged(async () => {
            const out: Message[] = [];
            const opened = await server.run({ action: 'open', url: `${base}/frames` }, { chat: 'other' });
            const { tab } = opened.value;
            const run = async (command: BrowserCommand) => {
                const answer = await server.run(command, { chat: 'other', tab });
                out.push(answer);
                return answer.value ?? answer;
            };
            // Frames of another site load in a process of their own.
            await expect.poll(async () => (await server.run({ action: 'read' }, { chat: 'other', tab })).value.text.split('Press me').length, { timeout: 10_000 }).toBe(3);
            const { frames } = await run({ action: 'frames' });
            for (const frame of frames.slice(1, 3)) {
                const inside = async (name: string) => (await run({ action: 'snapshot' })).elements.find((element: Message) => element.frame === frame.id && element.name.includes(name)).ref;
                await run({ action: 'click', ref: await inside('Press me') });
                await run({ action: 'type', ref: await inside('Inside'), text: 'typed' });
                await run({ action: 'eval', js: 'location.pathname', frame: frame.id });
                await run({ action: 'press', key: 'b', frame: frame.id });
                await run({ action: 'wait', text: 'typedb', frame: frame.id });
                await run({ action: 'read', frame: frame.id });
                await run({ action: 'scroll', direction: 'down', frame: frame.id });
            }
            await run({ action: 'read', frame: 'gone' });
            await run({ action: 'open', url: `${base}/long` });
            for (let offset = 0; offset < 24_000; offset += 8000) {await run({ action: 'read', offset });}
            await run({ action: 'click', ref: (await run({ action: 'snapshot' })).elements.at(-1).ref });
            await run({ action: 'open', url: `${base}/second` });
            await run({ action: 'read', offset: 8000 });
            return out;
        });
        expect(results.map((answer: Message) => answer.error).filter(Boolean)).toHaveLength(2);
        expect(JSON.stringify(results)).toContain('typedb');
    }, 180_000);

    it('shows and drives a page', async () => {
        const seen = await logged(async () => {
            const out: unknown[] = [];
            const viewer = server.view('viewer');
            await viewer.shows([]);
            viewer.send({ type: 'open', tab: 'v', url: `${base}/form` });
            out.push(await viewer.shows(['Form']));
            viewer.send({ type: 'watch', seq: 263, tab: 'v', width: 400, height: 300, scale: 2 });
            await expect.poll(() => viewer.frames.map(frame => frame.size), { timeout: 20_000 }).toContain('800x600');
            // Chromium may send a frame between the old size and the new one first, which is passed on.
            out.push([...new Set(viewer.frames.map(frame => `${frame.seq} ${frame.size}`))].slice(-2));
            viewer.mouse('v', 50, 20);
            await viewer.shows(['Clicked']);
            viewer.mouse('v', 50, 70);
            viewer.key('v', 'h');
            viewer.send({ type: 'input', tab: 'v', input: { kind: 'text', text: 'éllo' } });
            await viewer.shows(['Typed héllo']);
            viewer.key('v', 'a', { primary: true });
            viewer.key('v', 'x');
            await viewer.shows(['Typed x']);
            // A focused, untouched page sends nothing more.
            await expect.poll(async () => {
                const count = viewer.frames.length;
                await new Promise(resolve => setTimeout(resolve, 1200));
                return viewer.frames.length - count;
            }, { timeout: 20_000 }).toBe(0);
            // A window the page opens becomes a tab of its own.
            viewer.mouse('v', 20, 110);
            await viewer.shows(['Typed x', 'Second']);
            viewer.send({ type: 'navigate', tab: 'v', url: `${base}/second` });
            out.push(await viewer.shows(['Second', 'Second']));
            viewer.send({ type: 'nav', tab: 'v', action: 'back' });
            out.push(await viewer.shows(['Form', 'Second']));
            viewer.send({ type: 'nav', tab: 'v', action: 'back' });
            await viewer.has(1);
            viewer.send({ type: 'navigate', tab: 'v', url: 'https://outside.invalid/' });
            await viewer.has(2);
            // Pages outlive their viewers, and a view is opened once.
            viewer.close();
            const again = server.view('viewer');
            await again.shows(['Form', 'Second']);
            again.send({ type: 'open', tab: 'v', url: `${base}/second` });
            await new Promise(resolve => setTimeout(resolve, 300));
            again.send({ type: 'close', tab: 'v' });
            out.push(await again.shows(['Second']), viewer.got, again.got);
            again.close();
            return out;
        });
        expect(seen[1]).toEqual(['7 400x300', '7 800x600']);
    }, 180_000);

    it('takes comments and shows pins', async () => {
        const got = await logged(async () => {
            const viewer = server.view('comments');
            await viewer.shows([]);
            viewer.send({ type: 'open', tab: 'v', url: `${base}/tall` });
            const [{ url }] = await viewer.shows(['Tall']);
            expect(url).toContain('/tall');
            viewer.send({ type: 'watch', seq: 1, tab: 'v', width: 400, height: 300, scale: 1 });
            await expect.poll(() => viewer.frames.length, { timeout: 20_000 }).toBeGreaterThan(0);
            // Drawing a saved comment's pin also scrolls to it.
            const target = { selector: '#target', shadowHosts: [], tag: 'div', text: '' };
            viewer.send({ type: 'pins', tab: 'v', command: { pins: [{ id: 'c1', number: 4, state: 'open', target }, { id: 'c2', number: 5, state: 'open', target: { ...target, selector: '#missing', tag: 'nav', text: 'x' } }], reveal: 'c1' } });
            await viewer.has(1);
            viewer.send({ type: 'pins', tab: 'v', command: { pins: [{ id: 'c1', number: 4, state: 'lost', target }] } });
            await viewer.has(2);
            viewer.send({ type: 'annotate', tab: 'v', requestId: 'r1', action: 'start' });
            await viewer.has(3);
            const tab = (await server.run({ action: 'tabs' }, { chat: 'comments' })).value.tabs[0].id;
            const refused = await server.run({ action: 'screenshot' }, { chat: 'comments', tab });
            // The target sits in the middle of the page now; its pin does not take the click.
            viewer.mouse('v', 90, 150);
            await viewer.has(4);
            viewer.send({ type: 'input', tab: 'v', input: { kind: 'text', text: 'Make it blue' } });
            for (const [key, code, keyCode] of [['Tab', 'Tab', 9], ['Enter', 'Enter', 13]] as const) {
                for (const event of ['down', 'up']) {viewer.send({ type: 'input', tab: 'v', input: { kind: 'key', event, key, code, keyCode } });}
            }
            await viewer.has(5);
            viewer.send({ type: 'annotate', tab: 'v', requestId: 'r1', action: 'remove', id: '1' });
            await viewer.has(6);
            viewer.send({ type: 'annotate', tab: 'v', requestId: 'r1', action: 'remove', id: 'x' });
            await viewer.has(7);
            // Another request ends the first, and picks one thing only.
            viewer.send({ type: 'annotate', tab: 'v', requestId: 'r2', action: 'start', pick: true });
            await viewer.has(9);
            viewer.mouse('v', 90, 150);
            await viewer.has(10);
            viewer.send({ type: 'annotate', tab: 'v', requestId: 'r2', action: 'stop' });
            await expect.poll(() => viewer.got.filter(message => message.event?.type === 'ended').length).toBe(2);
            // The mode ends with its document.
            viewer.send({ type: 'annotate', tab: 'v', requestId: 'r3', action: 'start' });
            await expect.poll(() => viewer.got.at(-1)?.event?.type).toBe('started');
            viewer.send({ type: 'navigate', tab: 'v', url: `${base}/second` });
            await expect.poll(() => viewer.got.at(-1)?.event).toMatchObject({ type: 'ended' });
            await viewer.shows(['Second']);
            viewer.close();
            return [refused, viewer.got, await server.run({ action: 'screenshot' }, { chat: 'comments', tab })];
        });
        expect(got[0].error).toContain('The user is commenting on this page');
        expect(got[1].flatMap((message: Message) => message.event?.events ?? []).map((event: Message) => [event.type, event.image?.dataUrl])).toEqual(
            expect.arrayContaining([['selection', '80x40'], ['comment', undefined], ['delete', undefined]]));
        expect(got[2].value.image.data).toMatch(/^400x300$/);
    }, 180_000);

    it('shares pages with the agent', async () => {
        await logged(async () => {
            const [viewer, other] = [server.view('both'), server.view('other')];
            await viewer.shows([]);
            const { value: { tab } } = await server.run({ action: 'open', url: `${base}/form` }, { chat: 'both' });
            const agents = await viewer.shows(['Form']);
            expect(agents[0].id).toBe(tab);
            viewer.send({ type: 'open', tab: 'mine', url: `${base}/second` });
            await viewer.shows(['Form', 'Second']);
            const tabs = await server.run({ action: 'tabs' }, { chat: 'both' });
            expect(other.titles()).not.toContain('Form');
            await server.closeChat('both');
            await viewer.shows([]);
            for (const open of [viewer, other]) {open.close();}
            return [agents, tabs];
        });
    }, 120_000);

    it('keeps a shared sign-in to the viewer that shared it', async () => {
        const cookie = (name: string, extra: Message = {}) => ({ name, value: 'yes', domain: 'example.test', path: '/', secure: true, httpOnly: true, sameSite: 'Lax', ...extra });
        const got = await logged(async () => {
            const out: unknown[] = [];
            const [viewer, stranger] = [server.view('shared'), server.view('shared')];
            await Promise.all([viewer.shows([]), stranger.shows([])]);
            const share = (cookies: Message[], url = 'https://example.test/', key = SECRET) => viewer.send({ type: 'share', key, tab: 'local', url, cookies });
            share([cookie('sid')], undefined, 'short');
            share([cookie('foreign', { domain: 'other.test' })]);
            await viewer.has(2);
            share([cookie('sid')], 'http://example.test/');
            await viewer.has(3);
            share([cookie('sid'), cookie('__Host-strict', { sameSite: 'Strict' }), cookie('wide', { domain: '.example.test', sameSite: 'None' }), cookie('foreign', { domain: 'other.test' })]);
            const [page] = await viewer.shows(['example.test: __Host-strict sid wide']);
            await viewer.has(4);
            out.push(page, await server.run({ action: 'tabs' }, { chat: 'shared' }), await server.run({ action: 'select', tab: page.id }, { chat: 'shared' }));
            stranger.send({ type: 'resume', key: 'f'.repeat(32) });
            stranger.send({ type: 'navigate', tab: page.id, url: `${base}/second` });
            // Host-only cookies stay on their host, and other sites stay closed.
            viewer.send({ type: 'navigate', tab: page.id, url: 'https://app.example.test/' });
            await viewer.shows(['app.example.test: wide']);
            viewer.send({ type: 'navigate', tab: page.id, url: 'https://other.test/' });
            await viewer.has(5);
            // Found again with its key, and gone after Stop sharing.
            viewer.close();
            stranger.send({ type: 'resume', key: SECRET });
            await stranger.shows(['app.example.test: wide']);
            stranger.send({ type: 'stopSharing' });
            await stranger.shows([]);
            // Turning sharing off ends it as well.
            const last = server.view('shared');
            await last.shows([]);
            last.send({ type: 'share', key: SECRET, tab: 'local', url: 'https://example.test/', cookies: [cookie('fresh')] });
            await last.shows(['example.test: fresh']);
            await last.has(1);
            await server.configure({ 'browserControl.shareSignInEnabled': false });
            await last.shows([]);
            last.send({ type: 'share', key: SECRET, tab: 'local', url: 'https://example.test/', cookies: [cookie('late')] });
            await last.has(2);
            out.push(viewer.got, stranger.got, last.got);
            for (const open of [stranger, last]) {open.close();}
            return out;
        });
        expect(JSON.stringify(got)).not.toContain('yes');
        expect(got[3]).toHaveLength(5);
    }, 180_000);

    it('starts a new browser after a crash', async () => {
        const crashed = await logged(async () => {
            const viewer = server.view('viewer');
            const { value: { tab } } = await server.run({ action: 'open', url: `${base}/second` }, { chat: 'viewer' });
            await viewer.shows(['Second', 'Second']);
            const waiting = server.run({ action: 'wait', ms: 20_000 }, { chat: 'viewer', tab });
            await new Promise(resolve => setTimeout(resolve, 300));
            server.crash();
            // The rest of the error is what Chromium last logged.
            const [error] = (await waiting).error.split(':');
            const out = [error, await viewer.shows([]), await server.run({ action: 'open', url: `${base}/second` }, { chat: 'viewer' }), await viewer.shows(['Second'])];
            viewer.close();
            return out;
        });
        expect(crashed[0]).toBe('Chromium stopped (SIGKILL)');
    }, 120_000);

    it('disconnects viewers and ends the browser when it is turned off', async () => {
        const closed = await logged(async () => {
            const viewer = server.view('viewer');
            await viewer.shows(['Second']);
            await server.configure({ 'browserControl.serverBrowserEnabled': false });
            await expect.poll(() => viewer.closed).toBeDefined();
            await server.configure({ 'browserControl.serverBrowserEnabled': true });
            const again = await admitted(server);
            await again.shows([]);
            const opened = await server.run({ action: 'open', url: `${base}/second` });
            again.close();
            return [viewer.closed, opened];
        });
        expect(closed[0]).toBe(4003);
    }, 120_000);

    it('runs a chat\'s app and shows it to its viewers and its agent', async () => {
        await expect(server.app({ action: 'start', command: 'x' })).resolves.toEqual({ error: expect.stringContaining('turned off') });
        await server.configure({ 'browserControl.appPreviewEnabled': true });
        const says = (viewer: Viewer) => viewer.got.filter(message => message.type === 'app');
        const output = (viewer: Viewer) => viewer.got.filter(message => message.type === 'appOutput').reduce((text, message) => (message.more ? text : '') + message.text, '');
        const answers = (url: string) => fetch(url).then(response => response.text(), () => 'nothing');
        fs.writeFileSync(path.join(server.folder, 'app.js'), `
            require('http').createServer((request, response) => {
                console.log('asked for ' + request.url);
                response.setHeader('content-type', 'text/html');
                response.end('<title>My app</title><button onclick="this.textContent=\\'Pressed\\'">Press</button>');
            }).listen(process.argv[2] || process.env.PORT, () => console.log('ready 😀 ' + Object.keys(process.env).filter(name => name.startsWith('COC_STORE_OWNER_'))));
        `);

        const viewer = server.view('app');
        await viewer.shows([]);
        viewer.send({ type: 'app', action: 'show', tab: 'app:app' });
        await expect.poll(() => says(viewer)).toEqual([{ type: 'app', status: 'stopped', command: '' }]);
        viewer.send({ type: 'app', action: 'start', tab: 'app:app' });
        await expect.poll(() => viewer.got.at(-1)).toEqual({ type: 'error', tab: 'app:app', message: 'No command yet: say what starts the app' });

        // The agent starts it, and the user sees it.
        const started = (await server.app({ action: 'start', command: 'echo starting && node app.js {port}' })).value;
        expect(started, JSON.stringify(started)).toMatchObject({ status: 'running', tab: expect.any(String), output: expect.stringMatching(/^starting\r?\nready 😀 \r?\n/) });
        const [tab] = await viewer.shows(['My app']);
        expect(tab).toMatchObject({ id: 'app:app', url: started.url });
        await expect.poll(() => says(viewer).slice(1).map(message => message.status)).toEqual(['starting', 'running']);
        await expect.poll(() => output(viewer)).toContain('asked for /');
        const snapshot = (await server.run({ action: 'snapshot' }, { chat: 'app', tab: started.tab })).value;
        const clicked = await server.run({ action: 'click', ref: snapshot.elements[0].ref }, { chat: 'app', tab: started.tab });
        expect(clicked.value.elements[0].name).toBe('Pressed');

        // The user runs it again: same address, same tab.
        viewer.send({ type: 'app', action: 'start', tab: 'app:app' });
        await expect.poll(() => says(viewer).slice(3).map(message => message.url ?? message.status).slice(-2), { timeout: 30_000 }).toEqual(['starting', started.url]);
        expect(await viewer.shows(['My app'])).toHaveLength(1);

        // Another chat of the repository is offered the command that worked, and only a changed one runs.
        const other = server.view('app2');
        await other.shows([]);
        other.send({ type: 'app', action: 'show', tab: 'app:app2' });
        await expect.poll(() => says(other)).toEqual([{ type: 'app', status: 'stopped', command: 'echo starting && node app.js {port}' }]);
        const second = (await server.app({ action: 'start' }, 'app2')).value;
        expect(second.status).toBe('running');
        expect(second.url).not.toBe(started.url);
        expect((await server.app({ action: 'start', command: 'echo broken; exit 3' }, 'app2')).value).toMatchObject({ status: 'failed', error: expect.stringContaining('3'), output: expect.stringContaining('broken') });
        expect(await answers(second.url)).toBe('nothing');

        viewer.send({ type: 'app', action: 'stop' });
        await expect.poll(() => says(viewer).at(-1)!.status, { timeout: 30_000 }).toBe('stopped');
        expect(await answers(started.url)).toBe('nothing');

        // It ends with its chat, and with the setting.
        const again = (await server.app({ action: 'start' })).value;
        await server.closeChat('app');
        expect(await answers(again.url)).toBe('nothing');
        const last = (await server.app({ action: 'start', command: 'node app.js' })).value;
        expect(await answers(last.url)).toContain('My app');
        await server.configure({ 'browserControl.appPreviewEnabled': false });
        await expect.poll(() => answers(last.url), { timeout: 30_000 }).toBe('nothing');
        await server.configure({ 'browserControl.appPreviewEnabled': true });
        await server.resolve('app2');
        expect((await server.app({ action: 'start', command: 'node app.js' }, 'app2')).error).toContain('closed');
        await server.configure({ 'browserControl.appPreviewEnabled': false });
        viewer.close();
        other.close();
    }, 180_000);
});
