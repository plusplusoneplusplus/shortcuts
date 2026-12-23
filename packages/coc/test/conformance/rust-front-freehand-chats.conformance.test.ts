/**
 * Whole Freehand chats on a server whose ACP turns run in coc-server
 * (`COC_TURN_OWNER_ACP=server`), and the same with Node running them: the
 * reply is stored, a message sent while a turn runs waits for it, Stop ends
 * the turn and its agent, and a chat goes on with its session, also after a
 * restart. Freehand is coc-native's mock ACP agent.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createClient } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { ChatService, ExtensionKind, ExtensionService, ProjectService, Role } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const MOCK = path.resolve(__dirname, '../../../coc-native/rust/core/tests/fixtures/acp_turn/mock-agent.mjs');
const why = process.platform === 'win32' ? 'the fake freehand is a script, not an executable, on Windows' : rustFrontUnavailable();
const REPO = 'ws-freehand';

describe.skipIf(why !== undefined).each(['server', 'node'])(`Freehand chats, turns in %s${why ? ` [skipped: ${why}]` : ''}`, owner => {
    let dir: string;
    let front: RustFront;
    let env: Record<string, string>;

    const client = <T extends Parameters<typeof createClient>[0]>(service: T) =>
        createClient(service, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));
    const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 15_000, interval: 50 });

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-freehand-')));
        const data = path.join(dir, 'data');
        const repo = path.join(dir, 'repo');
        fs.mkdirSync(data);
        fs.mkdirSync(repo);
        fs.writeFileSync(path.join(data, 'config.yaml'),
            'defaultProvider: freehand\nfreehand:\n  enabled: true\nskills:\n  autoUpdate: false\n  defaultSkills: []\n');
        const freehand = path.join(dir, 'freehand');
        // Lists two models, writing down the parent; as an agent, writes down its process and its parent.
        fs.writeFileSync(freehand, `#!/bin/sh\n[ "$1" = models ] && echo $PPID >> "${dir}/listings" && echo mock-1 && echo "mock-2  (Mock Two)" && exit\necho "$$ $PPID" >> "${dir}/agents"\nexec "${process.execPath}" "${MOCK}" "$@"\n`, { mode: 0o755 });
        env = { COC_TURN_OWNER_ACP: owner, COC_FREEHAND_PATH: freehand, FREEHAND_HOME: path.join(dir, 'home') };
        front = await startRustFront('127.0.0.1', env, false, data);
        await client(ProjectService).createRepo({ id: REPO, rootPath: repo, name: 'freehand' });
    }, 180_000);
    afterAll(async () => {
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    const start = async (text: string): Promise<string> => {
        const { chat } = await client(ChatService).createChat({ repoId: REPO, text, title: 'Freehand', model: { provider: 'freehand' } });
        // A chat can be read and written to once its queued task has started.
        await until(() => client(ChatService).listMessages({ chatId: chat!.id, workspaceId: REPO }));
        return chat!.id;
    };
    const replies = async (chatId: string): Promise<string[]> => {
        const { messages } = await client(ChatService).listMessages({ chatId, workspaceId: REPO });
        return messages.filter(message => message.role === Role.ASSISTANT)
            .map(message => message.parts.map(part => part.kind.case === 'text' ? part.kind.value : '').join(''));
    };
    const running = (pid: number): boolean => {
        try { return process.kill(pid, 0); } catch { return false; }
    };

    const send = (chatId: string, text: string) => client(ChatService).sendMessage({ chatId, text, workspaceId: REPO });
    /** Every agent started so far, by process id, with its parent's. */
    const agents = () => fs.readFileSync(path.join(dir, 'agents'), 'utf8').trim().split('\n')
        .map(line => line.split(' ').map(Number)).map(([pid, parent]) => ({ pid, parent }));

    it('a reply is stored, and the next message goes on with the session', async () => {
        const chat = await start('hello');
        await until(async () => expect((await replies(chat)).join()).toContain('Echo: '));
        await send(chat, 'INFO');
        const info = await until(async () => JSON.parse((await replies(chat))[1]) as { turns: number });
        expect(info.turns).toBe(2);
        expect(front.log().includes('running ACP turns here')).toBe(owner === 'server');
        // The parent of every agent is the process that owns the turns.
        const isFront = agents().map(({ parent }) => parent === front.pid);
        expect(new Set(isFront)).toEqual(new Set([owner === 'server']));
        const { extensions } = await client(ExtensionService).listExtensions({ kinds: [ExtensionKind.PROVIDER], providerModels: true });
        const provider = extensions.find(extension => extension.id === 'provider:freehand');
        expect(provider!.agentProvider!.models.map(model => model.name)).toEqual(['mock-1', 'Mock Two']);
        const listings = fs.readFileSync(path.join(dir, 'listings'), 'utf8').trim().split('\n').map(Number);
        expect(new Set(listings.map(parent => parent === front.pid))).toEqual(new Set([owner === 'server']));
    }, 90_000);

    it('a message sent while a turn runs waits for it', async () => {
        const chat = await start('SLOW3000 first');
        await until(() => send(chat, 'second'));
        expect((await replies(chat)).join()).not.toContain('second');
        await until(async () => {
            const all = await replies(chat);
            expect(all).toHaveLength(2);
            expect(all[0]).toContain('first');
            expect(all[1]).toContain('second');
        });
    }, 90_000);

    it('Stop ends the turn and its agent, and the chat goes on, also after a restart', async () => {
        const chat = await start('HANG');
        await until(async () => expect((await replies(chat)).join()).toContain('working...'));
        const { pid } = agents().at(-1)!;
        expect(running(pid)).toBe(true);
        await client(ChatService).stopChat({ id: chat });
        await until(() => expect(running(pid)).toBe(false));
        await send(chat, 'after the stop');
        await until(async () => expect((await replies(chat)).at(-1)).toContain('after the stop'));

        await front.kill();
        front = await startRustFront('127.0.0.1', env, false, path.join(dir, 'data'));
        await send(chat, 'INFO');
        const info = await until(async () => JSON.parse((await replies(chat)).at(-1)!) as { turns: number });
        expect(info.turns).toBe(2);
    }, 120_000);

    it('killing the server mid-turn leaves no agent behind', async () => {
        const chat = await start('HANG');
        await until(async () => expect((await replies(chat)).join()).toContain('working...'));
        const { pid } = agents().at(-1)!;
        await front.kill();
        await until(() => expect(running(pid)).toBe(false));
    }, 90_000);
});
