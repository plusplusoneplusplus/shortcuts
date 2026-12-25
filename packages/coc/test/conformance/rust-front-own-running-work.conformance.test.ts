/**
 * Commands a chat's agent left running, on a coc-server without a Node server
 * (`COC_SERVER_WITHOUT_NODE`): the chat shows them until they exit or are stopped, and the
 * server counts them. `rust-front-chat-turns` checks the same with Node. The CLI is the fake one
 * of other tests. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { ChatMode, ChatService, ProjectService, ServerService } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const REPO = 'ws-running';
const until = <T>(check: () => T | Promise<T>, timeout = 20_000) => vi.waitFor(check, { timeout, interval: 50 });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe.skipIf(why !== undefined)(`Commands a chat left running, without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: RustFront;

    const client = <T extends Parameters<typeof createClient>[0]>(service: T) =>
        createClient(service, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));
    const chats = () => client(ChatService);
    const sql = (text: string, ...values: string[]) => {
        const database = new NativeDatabase(path.join(dir, 'data/processes.db'));
        try {
            return database.prepare(text).all(...values) as Record<string, unknown>[];
        } finally {
            database.close();
        }
    };
    const line = (id: string) => (JSON.parse(String(sql('SELECT metadata FROM processes WHERE id = ?', id)[0].metadata)) as { liveStatus?: { text: string } }).liveStatus?.text;
    const commands = async (id: string) => (await chats().getChat({ id })).chat!.backgroundCommands;
    const counted = async () => (await client(ServerService).getServer({})).server!.runningBackgroundCommands;

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-running-')));
        // The server's details name the dashboard's build, which this test has none of.
        const dist = path.join(dir, 'server/spa/client/dist');
        fs.mkdirSync(dist, { recursive: true });
        for (const file of ['bundle.css', 'bundle.js']) {fs.writeFileSync(path.join(dist, file), '');}
        front = await startWithoutNode(dir, REPO);
        await client(ProjectService).createRepo({ id: REPO, rootPath: path.join(dir, 'repo'), name: 'running' });
    }, 120_000);

    afterAll(async () => {
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('shows a command that a chat left running until it exits or is stopped', async () => {
        expect(await counted()).toBe(0);
        const leave = async () => {
            const { chat } = await chats().createChat({ repoId: REPO, text: 'leave a real server running', mode: ChatMode.AUTOPILOT, title: 'Server', model: { provider: 'copilot' } });
            const id = chat!.id;
            await until(() => expect(line(id)).toMatch(/^Reply finished · still running: /));
            const [command] = await commands(id);
            expect(alive(command.pid)).toBe(true);
            return { id, pid: command.pid };
        };
        const [exits, stopped] = [await leave(), await leave()];
        expect(await counted()).toBe(2);
        process.kill(exits.pid, 'SIGKILL');
        await until(() => expect(line(exits.id)).toBeUndefined());
        expect(await commands(exits.id)).toEqual([]);
        expect(await counted()).toBe(1);

        await chats().stopChat({ id: stopped.id });
        expect(alive(stopped.pid)).toBe(false);
        expect(await commands(stopped.id)).toEqual([]);
        await until(() => expect(line(stopped.id)).toBeUndefined());
        expect(await counted()).toBe(0);
        expect(front.log()).not.toContain('did not take the event background-commands');
    }, 60_000);
});
