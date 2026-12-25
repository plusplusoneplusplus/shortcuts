/**
 * The web terminal run by the Rust front (COC_STORE_OWNER_TERMINALS=server,
 * COC_SERVICE_OWNER_SERVER_SERVICE=server). Node answers the same calls with
 * the operations of coc-server, so both must say the same, and a page gets the
 * same shells whichever of them lets it in. Then the same terminal in a
 * coc-server that has no Node server. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { ProjectService, ServerService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import type { TerminalServerMessage } from '../../src/server/terminal/types';
import { sameServiceAnswer } from './front-parity';
import { rpcAddRepo, rustFrontUnavailable, startRustFront, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

/** A page's connection, and the wait for its next message of a type. */
async function connect(url: string, repoId: string, origin: string, pages: WebSocket[]) {
    const page = new WebSocket(`${url.replace('http', 'ws')}/ws/terminal?workspaceId=${repoId}`, { origin });
    pages.push(page);
    const got: TerminalServerMessage[] = [];
    page.on('message', data => { got.push(JSON.parse(String(data))); });
    await new Promise((resolve, reject) => { page.once('open', resolve); page.once('error', reject); });
    return {
        send: (message: object) => page.send(JSON.stringify(message)),
        next: <T extends TerminalServerMessage['type']>(type: T, text = '') => expect.poll(() => {
            const found = got.find(message => message.type === type && JSON.stringify(message).includes(text));
            return found as Extract<TerminalServerMessage, { type: T }> | undefined;
        }, { timeout: 30_000 }).toBeDefined().then(() => got.find(message => message.type === type) as Extract<TerminalServerMessage, { type: T }>),
    };
}

describe.skipIf(why !== undefined)(`Rust front terminals${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let repoId: string;
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-terminal-'));
    const pages: WebSocket[] = [];
    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_TERMINALS: 'server', COC_SERVICE_OWNER_SERVER_SERVICE: 'server' }, true);
        ({ id: repoId } = await rpcAddRepo(front.url)(folder, 'Repo'));
    });
    afterAll(async () => {
        for (const page of pages) {page.terminate();}
        await front?.close();
        fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });
    const same = (method: string, request: object) => sameServiceAnswer(front.url, ServerService, method, request);

    const open = (origin: string) => connect(front.url, repoId, origin, pages);

    it('shows one shell to the pages both servers let in', async () => {
        const page = await open('http://localhost:3000');
        page.send({ type: 'terminal-create', workspaceId: repoId });
        const { session } = await page.next('terminal-created');
        // coc-server leaves this spelling of a loopback origin to Node.
        const other = await open('http://LOCALHOST:3000');
        other.send({ type: 'terminal-attach', sessionId: session.id });
        expect((await other.next('terminal-created')).session).toMatchObject({ id: session.id, cwd: session.cwd });
        await other.next('terminal-replay');
        other.send({ type: 'terminal-input', sessionId: session.id, data: 'echo one-shell\r' });
        await page.next('terminal-output', 'one-shell');

        const { terminals } = await createCocClient(ServerService, createCocTransport({ baseUrl: front.url })).listTerminals({ repoId });
        expect(terminals).toMatchObject([{ id: session.id, status: 'running', cwd: session.cwd }]);
        await same('restartTerminal', { repoId, id: session.id });
        page.send({ type: 'terminal-close', sessionId: session.id });
        await expect.poll(async () => same('listTerminals', { repoId })).toEqual({});
    });

    it('refuses the same requests as Node', async () => {
        await same('listTerminals', { repoId: 'none' });
        await same('deleteTerminal', { repoId, id: 'none' });
        await same('restartTerminal', { repoId, id: 'none' });
        await expect(open('http://evil.example')).rejects.toThrow('403');
    });
});

describe.skipIf(why !== undefined)(`Terminals without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    const REPO = 'ws-terminals';
    const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-terminal-')));
    const pages: WebSocket[] = [];
    let front: RustFront;
    const calls = () => createCocClient(ServerService, createCocTransport({ baseUrl: front.url }));
    /** Stop it as a restart does: `close` would remove its data. */
    const stop = () => front.endedBy(async () => { process.kill(front.pid, 'SIGTERM'); });
    const start = async (enabled: boolean) => {
        front = await startWithoutNode(folder, REPO, {}, `terminal:\n  enabled: ${enabled}\n`);
    };
    afterAll(async () => {
        for (const page of pages) {page.terminate();}
        await front?.close();
        fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('runs a shell, and starts it again after a restart', async () => {
        await start(true);
        await createCocClient(ProjectService, createCocTransport({ baseUrl: front.url })).createRepo({ id: REPO, rootPath: path.join(folder, 'repo'), name: 'terminals' });
        const page = await connect(front.url, REPO, 'http://localhost:3000', pages);
        page.send({ type: 'terminal-create', workspaceId: REPO });
        const { session } = await page.next('terminal-created');
        expect(session.cwd).toBe(path.join(folder, 'repo'));
        page.send({ type: 'terminal-input', sessionId: session.id, data: 'echo no-node\r' });
        await page.next('terminal-output', 'no-node');
        await expect(calls().listTerminals({ repoId: 'none' })).rejects.toThrow('Repo none not found');

        await stop();
        await start(true);
        expect((await calls().listTerminals({ repoId: REPO })).terminals).toMatchObject([{ id: session.id, status: 'exited' }]);
        const { terminal } = await calls().restartTerminal({ repoId: REPO, id: session.id });
        expect(terminal).toMatchObject({ status: 'running', cwd: session.cwd });
        await calls().deleteTerminal({ repoId: REPO, id: terminal!.id });

        await stop();
        await start(false);
        expect((await calls().listTerminals({ repoId: REPO })).terminals).toEqual([]);
        await connect(front.url, REPO, 'http://localhost:3000', pages);
        await expect.poll(() => pages.at(-1)!.readyState).toBe(WebSocket.CLOSED);
    }, 120_000);
});
