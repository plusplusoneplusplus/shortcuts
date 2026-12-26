/**
 * Messages between projects on two servers: "home" sends to a project on "arm"
 * and gets the reply back, over a real event channel, HTTP and job ledgers on
 * disk, through a TCP hop that can be cut. Restarting a server opens a new one
 * on the same stored data.
 */

import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { DelegatedJob, DelegatedJobResult, NativeDeadPeerEvent } from '@plusplusoneplusplus/coc-native';
import { DelegatedJobStore } from '../../../src/server/delegation/delegated-job-store';
import { createProjectMessages, PROJECT_MESSAGE, PROJECT_MESSAGE_RESULT, type ProjectMessageDeps } from '../../../src/server/peers/project-messages';
import { ReviewDeliveryRejectedError } from '../../../src/server/processes/process-message-delivery-service';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { openPeer, registerOlderPeer } from '../../helpers/peers';
import { tcpHop } from '../../helpers/tcp-hop';

const cleanups: Array<() => Promise<void> | void> = [];
const HOME = '11111111-1111-4111-8111-111111111111';
const ARM = '22222222-2222-4222-8222-222222222222';
/** Makes `identity` the server that owns `dataDir`. */
const own = (dataDir: string, identity: string) =>
    fs.writeFileSync(path.join(dataDir, 'server-identity.json'), JSON.stringify({ version: 1, serverIdentity: identity }));
const until = (check: () => void) => vi.waitFor(check, { timeout: 15_000, interval: 20 });

afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
});

describe('messages between projects on two servers', () => {
    let tmp: string;
    let hop: Awaited<ReturnType<typeof tcpHop>>;
    let home: Awaited<ReturnType<typeof openServer>>;
    let arm: Awaited<ReturnType<typeof openServer>>;
    /** What reached arm's project chat, by receipt, as its chat store would keep it. */
    let posted: Map<string, string>;
    let armOver: Partial<ProjectMessageDeps>;
    /** Who answers at arm's address in its place. */
    let armUrl: string | undefined;
    const parent = { workspaceId: 'group-home', processId: 'home-chat' };

    beforeEach(async () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'project-messages-'));
        cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
        posted = new Map();
        armOver = {};
        armUrl = undefined;
        arm = await openArm();
        // Looks `arm` up per connection, so a restarted one answers on the same address.
        hop = await tcpHop(() => armUrl ?? arm.url);
        cleanups.push(() => hop.close());
        home = await openHome();
    });

    async function openServer(name: string, project: string, over: Partial<ProjectMessageDeps>) {
        const dataDir = path.join(tmp, name);
        fs.mkdirSync(dataDir, { recursive: true });
        own(dataDir, name === 'home' ? HOME : ARM);
        const store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        const jobs = new DelegatedJobStore(store.getDatabase(), dataDir);
        const peer = await openPeer(jobs.serverIdentity, dataDir);
        const { channel } = peer;
        const messages = createProjectMessages({
            channel, jobs, ready: Promise.resolve(),
            store: { getWorkspaces: async () => [{ id: project }] as never },
            remotes: { list: () => [{ id: 'arm', label: 'Arm box', serverIdentity: ARM }] as never },
            projectChat: async id => id === 'group-arm' ? 'arm-chat' : undefined,
            deliver: async (_project, _chat, receiptId, content) => { posted.set(receiptId, content); },
            settle: async () => {}, onResult: async () => {},
            ...over,
        });
        let open = true;
        const close = async () => {
            if (!open) return;
            open = false;
            await peer.close();
            store.close();
        };
        cleanups.push(close);
        return { jobs, channel, url: peer.url, log: peer.log, close, send: messages.send, reply: messages.reply, rows: () => jobs.list(project) };
    }

    const openArm = () => openServer('arm', 'group-arm', armOver);
    /** `results`: every reply handed to home's chat, as often as it is handed over. */
    const results: DelegatedJob[] = [];
    async function openHome() {
        results.length = 0;
        const server = await openServer('home', 'group-home', { onResult: async job => { results.push(job); } });
        server.channel.setPeers([{ identity: ARM, url: hop.url }]);
        return server;
    }

    const send = () => home.send({ serverId: 'arm', projectId: 'group-arm', title: 'Arm', content: 'How is the build?', parent });
    /** The turn that arm's project chat ran for its one message ends. */
    function finishTurn(result: Partial<DelegatedJobResult> = {}) {
        const [job] = arm.rows();
        arm.jobs.recordResult('group-arm', job.id, {
            terminalEventId: `turn:${job.id}`, outcome: 'completed', summary: 'It is green.', links: ['/chats/arm-only'], ...result,
        });
        return arm.rows()[0];
    }
    /** Hands arm's recorded result back, as DelegatedJobReviews does. */
    const reply = (job: DelegatedJob) => arm.reply(job);

    it('posts the message in the project chat and brings the reply back', async () => {
        const sent = await send();
        expect(sent).toMatchObject({ serverIdentity: ARM, processId: 'arm-chat' });
        await until(() => expect(arm.rows()).toHaveLength(1));
        const receipt = `peer:${HOME}:${sent.jobId}`;
        expect([...posted]).toEqual([[receipt, 'How is the build?']]);
        expect(arm.rows()[0]).toMatchObject({
            id: receipt, child: { workspaceId: 'group-arm', processId: 'arm-chat', requestId: receipt },
            replyTo: { serverIdentity: HOME, workspaceId: 'group-home', jobId: sent.jobId },
        });
        await reply(finishTurn());
        await until(() => expect(results).toHaveLength(1));
        expect(results[0]).toMatchObject({
            id: sent.jobId, title: 'Arm', parent, remote: { serverIdentity: ARM },
            terminal: { result: { outcome: 'completed', summary: 'It is green.', links: [] } },
        });
    });

    it('delivers once when the connection is cut and both servers restart, before the message and before the reply', async () => {
        // The check gets through, then the connection drops before the message does.
        const request = home.channel.request.bind(home.channel);
        vi.spyOn(home.channel, 'request').mockImplementation(async (...args) => {
            const answer = await request(...args as Parameters<typeof request>);
            await hop.cut();
            return answer as never;
        });
        const { jobId } = await send();
        expect(posted.size).toBe(0);
        await home.close();
        await arm.close();
        arm = await openArm();
        home = await openHome();
        await hop.restore();
        await until(() => expect(arm.rows()).toHaveLength(1));

        await hop.cut();
        await reply(finishTurn());
        await arm.close();
        await home.close();
        home = await openHome();
        arm = await openArm();
        expect(results).toEqual([]);
        await hop.restore();
        await until(() => expect(results).toHaveLength(1));
        expect(results[0]).toMatchObject({ id: jobId, terminal: { result: { summary: 'It is green.' } } });
        expect(posted.size).toBe(1);
        expect(arm.rows()).toHaveLength(1);
    }, 40_000);

    it('registers once when the server stops after posting the message', async () => {
        let stopped = false;
        armOver = { deliver: async (_project, _chat, receiptId, content) => {
            posted.set(receiptId, content);
            if (!stopped) { stopped = true; throw new Error('stopped'); }
        } };
        await arm.close();
        arm = await openArm();
        await send();
        await until(() => expect(arm.rows()).toHaveLength(1));
        expect(posted.size).toBe(1);
    }, 20_000);

    it('says to update a server that is too old, and sends nothing', async () => {
        await arm.close();
        const older = createRpcHandler(registerOlderPeer);
        const server = http.createServer((req, res) => { older(req, res); });
        await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
        cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
        armUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        await expect(send()).rejects.toMatchObject({
            dispatchState: 'not-started',
            message: '"Arm box" runs an older CoC that cannot take messages from other projects. Update CoC on "Arm box", then send the message again. Nothing was sent.',
        });
        expect(home.rows()).toEqual([]);
    }, 20_000);

    it('sends nothing to a server it cannot reach, or to a project without a chat', async () => {
        await expect(home.send({ serverId: 'arm', projectId: 'group-other', title: 'Other', content: 'Hi', parent }))
            .rejects.toMatchObject({ dispatchState: 'not-started', message: expect.stringContaining('no project chat') });
        await hop.cut();
        await expect(send()).rejects.toMatchObject({ dispatchState: 'not-started', message: expect.stringMatching(/^Could not reach "Arm box": .*Nothing was sent\.$/) });
        expect(home.rows()).toEqual([]);
    }, 40_000);

    it('returns a refusal of the project chat as a failed reply', async () => {
        armOver = { deliver: async () => { throw new ReviewDeliveryRejectedError('The chat is archived.'); } };
        // Home holds its stream open at arm when arm restarts: the reply comes on the new one.
        await until(() => expect(home.channel.status()).toMatchObject([{ peer: ARM, connected: true }]));
        const t0 = Date.now();
        const timeline: string[] = [];
        const mark = (what: string) => timeline.push(`${Date.now() - t0}ms ${what}`);
        const watch = setInterval(() => mark(`home status ${JSON.stringify(home.channel.status())}`), 250);
        try {
            mark('closing arm');
            require('fs').appendFileSync(require('path').join(require('os').tmpdir(), 'pm-diag.log'), `CLOSING ARM ${new Date().toISOString()}\n`);
            const oldPort = new URL(arm.url).port;
            await arm.close();
            mark('arm closed');
            require('fs').appendFileSync(require('path').join(require('os').tmpdir(), 'pm-diag.log'), `ARM CLOSED ${new Date().toISOString()}\n`);
            let newPort = '0';
            const ps = (script: string) => { try { return require('child_process').execFileSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf-8' }); } catch (e) { return `(${String(e).slice(0, 200)})`; } };
            const ports = () => process.platform !== 'win32' ? '' : ps(`Get-NetTCPConnection -ErrorAction SilentlyContinue | Where-Object { @(${oldPort}, ${new URL(hop.url).port}, ${newPort}) -contains $_.LocalPort -or @(${oldPort}, ${new URL(hop.url).port}, ${newPort}) -contains $_.RemotePort } | ForEach-Object { '{0} {1} -> {2} owner {3}' -f $_.State, $_.LocalPort, $_.RemotePort, $_.OwningProcess } | Out-String`);
            mark(`after close (old ${oldPort}, hop ${new URL(hop.url).port}):\n${ports()}`);
            arm = await openArm();
            mark(`arm open at ${arm.url}`);
            newPort = new URL(arm.url).port;
            const sent = await send();
            mark(`sent ${JSON.stringify(sent)}`);
            setTimeout(() => mark(`at +3s (new ${newPort}), arm status ${JSON.stringify(arm.channel.status())}:\n${ports()}`), 3000);
            setTimeout(() => mark(`at +8s:\n${ports()}`), 8000);
            await until(() => expect(results).toHaveLength(1));
            mark('result');
        } catch (error) {
            mark(`arm rows ${JSON.stringify(arm.rows())}`);
            mark(`home rows ${JSON.stringify(home.rows())}`);
            fs.appendFileSync(path.join(os.tmpdir(), 'pm-diag.log'), `PM-DIAG timeline\n${timeline.join('\n')}\nPM-DIAG home log\n${home.log().slice(-6000)}\nPM-DIAG arm log\n${arm.log().slice(-6000)}\n`);
            throw error;
        } finally {
            clearInterval(watch);
            fs.appendFileSync(path.join(os.tmpdir(), 'pm-diag.log'), `PM-DIAG final timeline\n${timeline.join('\n')}\n`);
        }
        expect(results[0].terminal!.result).toMatchObject({ outcome: 'failed', reason: 'The chat is archived.' });
        expect(arm.rows()).toEqual([]);
    }, 20_000);

    it('takes a reply only from the server that got the message, and fails one it cannot read', async () => {
        const { jobId } = await send();
        const { channel: eve, url, close } = await openPeer('eve-id');
        cleanups.push(close);
        home.channel.setPeers([{ identity: ARM, url: hop.url }, { identity: 'eve-id', url }]);
        const result = { terminalEventId: 'x', outcome: 'completed', summary: 'Forged', links: [] };
        const seen = new Promise<void>(resolve => { home.channel.on('told', () => resolve()); });
        await eve.send(HOME, PROJECT_MESSAGE_RESULT, { workspaceId: 'group-home', jobId, result });
        await eve.send(HOME, 'told', {});
        await seen;
        expect(results).toEqual([]);

        await arm.channel.send(HOME, PROJECT_MESSAGE_RESULT, { workspaceId: 'group-home', jobId, result: { outcome: 'great' } });
        await until(() => expect(results).toHaveLength(1));
        expect(results[0].terminal!.result).toMatchObject({ outcome: 'failed', summary: 'The reply could not be read.' });
    }, 20_000);
});

describe('project messages that were given up on', () => {
    function deps() {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'project-messages-'));
        own(tmp, HOME);
        const store = new SqliteProcessStore({ dbPath: path.join(tmp, 'processes.db') });
        cleanups.push(() => { store.close(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
        const givenUp = new Map<string, (event: NativeDeadPeerEvent) => Promise<void>>();
        const jobs = new DelegatedJobStore(store.getDatabase(), tmp);
        const channel = { identity: HOME, on: vi.fn(), send: vi.fn(), request: async () => ({ chatId: 'arm-chat' }), onGivenUp: (type: string, listener: never) => givenUp.set(type, listener) };
        const onResult = vi.fn(async () => {});
        const { send } = createProjectMessages({
            channel: channel as never, jobs, onResult, ready: Promise.resolve(), settle: async () => {},
            store: { getWorkspaces: async () => [{ id: 'group' }] as never },
            remotes: { list: () => [{ id: 'arm', label: 'Arm box', serverIdentity: ARM }] as never },
            projectChat: async () => undefined, deliver: async () => {},
        });
        const giveUp = (type: string, id: string) => givenUp.get(type)!({ id, type, peer: ARM, reason: 'not delivered within 24 hours' } as NativeDeadPeerEvent);
        return { jobs, channel, onResult, send, giveUp };
    }
    const chat = { workspaceId: 'group', processId: 'chat' };

    it('tells the sending chat that its message was not delivered', async () => {
        const { send, giveUp, onResult } = deps();
        const { jobId } = await send({ serverId: 'arm', projectId: 'group-arm', title: 'Arm', content: 'Hi', parent: chat });
        await giveUp(PROJECT_MESSAGE, jobId);
        expect(onResult).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            id: jobId, terminal: expect.objectContaining({ result: expect.objectContaining({ outcome: 'failed', reason: 'not delivered within 24 hours' }) }),
        }));
    });

    it('queues a reply again for a server that was away for a day, but not for more than a week', async () => {
        const { jobs, channel, giveUp } = deps();
        const id = `peer:${ARM}:m1`;
        jobs.register({ id, kind: 'project-message', title: 'Message', parent: chat, child: { ...chat, requestId: id }, replyTo: { serverIdentity: ARM, workspaceId: 'their-group', jobId: 'm1' } });
        jobs.recordResult('group', id, { terminalEventId: 'e1', outcome: 'completed', summary: 'Done', links: [] });
        await giveUp(PROJECT_MESSAGE_RESULT, 'm1:result');
        expect(channel.send).toHaveBeenCalledExactlyOnceWith(ARM, PROJECT_MESSAGE_RESULT,
            { workspaceId: 'their-group', jobId: 'm1', result: expect.objectContaining({ summary: 'Done' }) }, { id: 'm1:result' });
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 8 * 24 * 60 * 60 * 1000);
        await giveUp(PROJECT_MESSAGE_RESULT, 'm1:result');
        vi.restoreAllMocks();
        expect(channel.send).toHaveBeenCalledOnce();
    });

    it('fails a message that could not be queued, without telling the chat twice', async () => {
        const { jobs, channel, send, onResult } = deps();
        channel.send.mockImplementation(() => { throw new Error('event is too large'); });
        await expect(send({ serverId: 'arm', projectId: 'group-arm', title: 'Arm', content: 'Hi', parent: chat }))
            .rejects.toMatchObject({ dispatchState: 'not-started', message: 'event is too large. Nothing was sent.' });
        expect(jobs.list('group')[0].terminal).toMatchObject({ result: { outcome: 'failed' }, delivery: { state: 'failed' } });
        expect(onResult).not.toHaveBeenCalled();
    });
});
