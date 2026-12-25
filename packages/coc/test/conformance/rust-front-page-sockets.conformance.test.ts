/**
 * The dashboard's `/ws` run by the Rust front (COC_STORE_OWNER_PAGE_SOCKETS=server).
 * The same pages, agent commands and questions run against a server whose
 * sockets are Node's and one whose sockets are coc-server's; every page must
 * get the same messages and every caller the same answer. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

type Message = Record<string, any>;
interface Page {
    got: Message[];
    send(message: unknown): void;
    /** The newest message of a type, once one more than last time is there. */
    next(type: string): Promise<Message>;
    close(): Promise<void>;
}
interface Server {
    page(origin?: string): Promise<Page>;
    call(on: string, call: string, ...args: unknown[]): Promise<Message>;
    stopped(after: number, on: string, call: string, ...args: unknown[]): Promise<Message>;
    configure(values: Message): Promise<unknown>;
    dataDir: string;
    close(): Promise<void>;
}

const frame = { id: 'f-one', origin: 'https://fixture.test', name: '', document: 'd-one', status: 'ready', depth: 0 };
const framed = { frame: 'f-one', document: 'd-one', frames: [frame] };

async function start(owner: 'node' | 'server'): Promise<Server> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-pages-'));
    const portFile = path.join(dir, 'port');
    const front: RustFront = await startRustFront('127.0.0.1', {
        COC_STORE_OWNER_PAGE_SOCKETS: owner,
        COC_PAGE_CONTROL: portFile,
        NODE_OPTIONS: `--import=${pathToFileURL(path.join(__dirname, 'page-control.mjs')).href}`,
    });
    const sockets: WebSocket[] = [];
    const post = async (body: object) => (await fetch(`http://127.0.0.1:${fs.readFileSync(portFile, 'utf8')}`, { method: 'POST', body: JSON.stringify(body) })).json() as Promise<Message>;
    return {
        dataDir: front.dataDir,
        async page(origin = 'http://localhost:3000') {
            const socket = new WebSocket(`${front.url.replace('http', 'ws')}/ws`, { origin });
            sockets.push(socket);
            const got: Message[] = [];
            const seen: Record<string, number> = {};
            socket.on('message', data => { got.push(JSON.parse(String(data))); });
            await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
            const next = async (type: string) => {
                const wanted = seen[type] = (seen[type] ?? 0) + 1;
                await expect.poll(() => got.filter(message => message.type === type).length, { timeout: 20_000, message: `${type} in ${JSON.stringify(got)}` }).toBeGreaterThanOrEqual(wanted);
                return got.filter(message => message.type === type)[wanted - 1];
            };
            await next('welcome');
            return {
                got, next,
                send: message => socket.send(typeof message === 'string' ? message : JSON.stringify(message)),
                close: async () => {
                    const closed = new Promise(resolve => socket.once('close', resolve));
                    socket.close();
                    await closed;
                },
            };
        },
        call: (on, call, ...args) => post({ on, call, args }),
        stopped: (stopAfter, on, call, ...args) => post({ on, call, args, stopAfter }),
        configure: values => fetch(`${front.url}/rpc/coc.v1.SettingService/UpdateSettings`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: { kind: 'SETTING_SCOPE_KIND_SERVER' }, values }),
        }).then(res => { expect(res.status).toBe(200); }),
        async close() {
            for (const socket of sockets) {socket.terminate();}
            await front.close();
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        },
    };
}

/** What happened, with made-up ids and times numbered in the order they first show. */
function normalized(events: unknown): unknown {
    const ids = new Map<string, string>();
    return JSON.parse(JSON.stringify(events)
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g, id => ids.get(id) ?? ids.set(id, `id-${ids.size}`).get(id)!)
        .replace(/"timestamp":\d{13}/g, '"timestamp":0'));
}

describe.skipIf(why !== undefined)(`Rust front page sockets${why ? ` [skipped: ${why}]` : ''}`, () => {
    let servers: Server[];
    beforeAll(async () => { servers = await Promise.all([start('node'), start('server')]); });
    afterAll(async () => { await Promise.all((servers ?? []).map(server => server.close())); });

    /** Runs a scenario on both servers; what it returns must be the same. */
    async function both(scenario: (server: Server) => Promise<unknown>): Promise<any> {
        const [node, rust] = await Promise.all(servers.map(async server => normalized(await scenario(server))));
        expect(rust).toEqual(node);
        return rust;
    }
    /** Every message sent before this one has been taken up. */
    const taken = async (page: Page) => { page.send({ type: 'ping' }); await page.next('pong'); };

    it('greets a page, answers its ping and passes over what it does not know', async () => {
        const got = await both(async server => {
            const page = await server.page();
            for (const message of ['no json', 'null', '7', '[]', { type: 'nothing' }, { type: 5 }, { type: 'browser-capability' }]) {page.send(message);}
            await taken(page);
            await page.close();
            return page.got;
        });
        expect(got).toEqual([{ type: 'welcome', clientId: 'id-0', timestamp: 0 }, { type: 'pong' }]);
    });

    it('lets in the same pages', async () => {
        for (const server of servers) {
            await expect(server.page('http://evil.example')).rejects.toThrow('403');
            // coc-server leaves this spelling of a loopback origin to Node, which hands the socket on.
            const page = await server.page('http://LOCALHOST:3000');
            await taken(page);
            await page.close();
        }
    });

    it('asks the most recently focused dashboard and checks its answer', async () => {
        const answers = await both(async server => {
            const [first, second] = [await server.page(), await server.page()];
            const out: unknown[] = [await server.call('dashboardDiscovery', 'listWorkspaces', 'w')];
            for (const page of [first, second]) {
                page.send({ type: 'dashboard-discovery-capability', workspaceId: 'w', revision: 'r1', focused: true });
                await taken(page);
            }
            const workspaces = [{ serverIdentity: 's', serverLabel: 'Mac', serverKind: 'local', workspaceId: 'w', workspaceLabel: 'Repo', type: 'repo', online: true }];
            const listed = server.call('dashboardDiscovery', 'listWorkspaces', 'w');
            const { request } = await second.next('dashboard-workspaces-request');
            // Another page's answer does not count.
            first.send({ type: 'dashboard-workspaces-result', reply: { id: request.id, ok: true, workspaces: [] } });
            await taken(first);
            second.send({ type: 'dashboard-workspaces-result', reply: { id: request.id, ok: true, workspaces } });
            out.push(await listed);

            const query = { target: { serverIdentity: 's', workspaceId: 'w' }, title: 'fix', limit: 10, offset: 0 };
            const answer = { target: query.target, serverLabel: 'Mac', workspaceLabel: 'Repo', serverKind: 'local', verification: 'verified', total: 1, conversations: [{ processId: 'p', title: 'Fix "it" 😀' }] };
            for (const result of [answer, { ...answer, total: 5 }]) {
                const found = server.call('dashboardDiscovery', 'searchChats', 'w', query);
                const { request } = await second.next('dashboard-chats-request');
                second.send({ type: 'dashboard-chats-result', reply: { id: request.id, ok: true, result } });
                out.push(await found);
            }
            out.push(await server.call('dashboardDiscovery', 'searchChats', 'w', { title: '' }));
            out.push(await server.stopped(300, 'dashboardDiscovery', 'listWorkspaces', 'w'));
            await second.next('dashboard-workspaces-request');
            await second.next('dashboard-discovery-cancel');
            const lost = server.call('dashboardDiscovery', 'listWorkspaces', 'w');
            await second.next('dashboard-workspaces-request');
            await second.close();
            out.push(await lost);
            await first.close();
            return [out, first.got, second.got];
        });
        expect(answers[0].map((answer: Message) => answer.error ?? 'ok')).toEqual([
            'No dashboard is available for this workspace', 'ok', 'ok', 'Invalid dashboard chat discovery response',
            'Invalid dashboard chat query', 'stopped by the user', 'Dashboard discovery scope disconnected or changed',
        ]);
    });

    it('runs an agent\'s browser commands in one window under the live settings', async () => {
        const answers = await both(async server => {
            const execute = (command: Message, ...rest: unknown[]) => server.call('browserControl', 'execute', 'w', 'p', command, ...rest);
            const out: unknown[] = [await execute({ action: 'snapshot' })];
            const page = await server.page();
            /** Every change made in Node before this has reached the pages' owner, which hears of them in order. */
            const told = async () => {
                await server.call('', 'broadcastProcessEvent', { type: 'process-updated', process: { id: 'p', workspaceId: 'w', status: 'running' } });
                await page.next('process-updated');
            };
            await server.configure({ 'browserControl.enabled': true });
            await told();
            out.push(await execute({ action: 'snapshot' }));
            page.send({ type: 'browser-capability', workspaceId: 'w', focused: true, humanTakeoverSupported: true });
            await taken(page);
            const reply = (request: Message, rest: Message) => page.send({ type: 'browser-command-result', reply: { id: request.id, ...rest } });

            const text = 'line\n"quoted" \u2028 😀 1.50';
            const read = execute({ action: 'type', ref: 'e1', text }, 'tab', null, 'turn-1', 0);
            const { request } = await page.next('browser-command');
            reply(request, { ok: true, result: { ...framed, elements: [], text, value: { ratio: 1.5, big: 1e21, empty: null } } });
            out.push(await read);
            for (const rest of [{ ok: false, error: 'No such element' }, { ok: true, result: { text: 'no frames' } }]) {
                const failed = execute({ action: 'click', ref: 'e1' }, null, null, 'turn-1');
                reply((await page.next('browser-command')).request, rest);
                out.push(await failed);
            }
            out.push(await execute({ action: 'click', ref: 'e1' }, null, null, 'turn-1', null, false));

            // The agent opens a site nobody approved; the user allows it once.
            const open = execute({ action: 'open', url: 'https://example.test/' }, null, null, 'turn-1');
            const opened = (await page.next('browser-command')).request;
            const check = (checkId: string, url: string, processId = 'p') => page.send({ type: 'browser-navigation-check', checkId, workspaceId: 'w', processId, turnId: 'turn-1', url });
            check('c1', 'https://a.example.test/');
            await page.next('browser-navigation-prompt');
            page.send({ type: 'browser-navigation-answer', checkId: 'c1', answer: 'once' });
            await page.next('browser-navigation-decision');
            check('c2', 'https://b.example.test/');
            check('c3', 'https://github.com/');
            await page.next('browser-navigation-decision');
            await page.next('browser-navigation-decision');
            check('c4', 'https://always.test/');
            await page.next('browser-navigation-prompt');
            page.send({ type: 'browser-navigation-answer', checkId: 'c4', answer: 'always' });
            await page.next('browser-navigation-decision');
            check('c5', 'https://denied.test/');
            await page.next('browser-navigation-prompt');
            page.send({ type: 'browser-navigation-answer', checkId: 'c5', answer: 'deny' });
            out.push(await open, opened.command);
            out.push(JSON.parse(fs.readFileSync(path.join(server.dataDir, 'browser-approved-sites.json'), 'utf8')).sites.includes('always.test'));
            // A deleted chat's sites are asked for again.
            await server.call('browserControl', 'forgetConversation', 'w', 'p');
            await told();
            check('c6', 'https://b.example.test/');
            await page.next('browser-navigation-prompt');

            // The user takes the browser over and gives it back.
            await server.configure({ 'browserControl.humanTakeoverEnabled': true });
            await told();
            const takeover = (status: string) => page.send({ type: 'browser-takeover-state', state: { workspaceId: 'w', processId: 'p', turnId: 'turn-1', status } });
            const revision = async () => (await server.call('browserControl', 'getHumanTakeoverRevision', 'w', 'p')).value;
            out.push(await revision());
            takeover('human');
            await taken(page);
            out.push(await revision());
            takeover('agent');
            await taken(page);
            out.push(await revision());

            out.push(await server.stopped(300, 'browserControl', 'execute', 'w', 'p', { action: 'snapshot' }, null, null, 'turn-1'));
            await page.next('browser-command');
            await page.next('browser-command-cancel');
            await page.next('browser-turn-finished');

            // A finished turn and a changed chat reach the window in that order.
            const last = execute({ action: 'tabs' }, null, null, 'turn-2');
            reply((await page.next('browser-command')).request, { ok: true, result: { ...framed, tabs: [] } });
            out.push(await last);
            await server.call('', 'broadcastProcessEvent', { type: 'process-updated', process: { id: 'p', workspaceId: 'w', status: 'completed', title: '😀' } });
            await page.next('process-updated');

            const off = execute({ action: 'tabs' }, null, null, 'turn-3');
            await page.next('browser-command');
            await server.configure({ 'browserControl.enabled': false });
            out.push(await off);
            // The agent's answer does not wait for what the window is told.
            await page.next('browser-command-cancel');
            await page.close();
            return [out, page.got];
        });
        const errors = answers[0].map((answer: Message) => answer?.error).filter(Boolean);
        expect(answers[0][2].value).toMatchObject({ value: { ratio: 1.5, big: 1e21, empty: null } });
        expect(errors).toEqual([
            'Browser control is disabled', 'No CoC desktop window is open for this workspace', 'No such element',
            'Unsupported desktop capability: browser frame control requires frame-aware results', 'demo-no-input: ask the user before acting in the browser',
            'user denied access to denied.test', 'stopped by the user', 'Browser control turned off during command',
        ]);
    });
});
