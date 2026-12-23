/**
 * End to end: a running chat's tool calls, emitted by the real executor into a
 * real process store on a sandbox host, move the thread's activityAt and
 * preview as the origin's ListSandboxThreads RPC reports them.
 */

import { fetchPeers } from '../../helpers/fetch-peers';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { createCocClient, createCocTransport, SandboxService as SandboxServiceDef } from '@plusplusoneplusplus/coc-api';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { createRouter } from '../../../src/server/shared/router';
import { createRpcHandler } from '../../../src/server/rpc/rpc-handler';
import { registerSandboxService } from '../../../src/server/rpc/sandbox-service';
import { BaseExecutor } from '../../../src/server/executors/base-executor';
import { SandboxService, type SandboxGitRunner } from '../../../src/server/sandboxes/sandbox-service';
import { RemoteProjectChats } from '../../../src/server/sandboxes/remote-project-chats';
import { createRepoGroup, updateRepoGroup } from '../../../src/server/workspaces/repo-group-workspace';
import { registerSandboxRoutes } from '../helpers/sandbox-rest-routes';
import { createMockProcessStore } from '../helpers/mock-process-store';
import type { Route } from '../../../src/server/types';

class LiveExecutor extends BaseExecutor {
    public toolHandler(processId: string) { return this.buildToolEventHandler(processId, () => 0); }
}

const URL_APP = 'https://git.example.test/acme/app.git';

function git(cwd: string, ...args: string[]) {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' });
}

function makeBareRepo(root: string, name: string): string {
    const work = path.join(root, `${name}-work`);
    fs.mkdirSync(work, { recursive: true });
    git(work, 'init', '-q', '-b', 'main');
    git(work, 'config', 'user.email', 't@t.com');
    git(work, 'config', 'user.name', 'T');
    git(work, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(work, 'README.md'), 'x\n');
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'init');
    const bare = path.join(root, `${name}.git`);
    execFileSync('git', ['clone', '-q', '--bare', work, bare]);
    return bare;
}

async function listen(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<{ server: http.Server; url: string }> {
    const server = http.createServer(handler);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

describe('ListSandboxThreads for a running chat', () => {
    let tmp: string;
    let hostStore: SqliteProcessStore;
    let host: SandboxService;
    let chats: RemoteProjectChats;
    let remote: { server: http.Server; url: string };
    let origin: { server: http.Server; url: string };
    let groupId: string;

    beforeEach(async () => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'thread-activity-')));
        const bare: Record<string, string> = { [URL_APP]: makeBareRepo(tmp, 'app') };
        const runner: SandboxGitRunner = async (args, cwd) =>
            execFileSync('git', ['-C', cwd, ...args.map(arg => bare[arg] ?? arg)], { encoding: 'utf-8' });
        hostStore = new SqliteProcessStore({ dbPath: path.join(tmp, 'host.db') });
        host = new SandboxService({
            dataDir: path.join(tmp, 'remote'), store: hostStore, isEnabled: () => true, maxSandboxes: () => 10, git: runner,
            startChat: async () => 'queue_task-1',
        });
        const routes: Route[] = [];
        registerSandboxRoutes(routes, host);
        const router = createRouter({ routes, spaHtml: '' });
        const rpc = createRpcHandler(r => registerSandboxService(r, { host }));
        remote = await listen((req, res) => { if (!rpc(req, res)) { router(req, res); } });

        const localStore = createMockProcessStore();
        const rootPath = path.join(tmp, 'clones', 'app');
        fs.mkdirSync(rootPath, { recursive: true });
        await localStore.registerWorkspace({ id: 'ws-app', name: 'app', rootPath, remoteUrl: URL_APP });
        const localData = path.join(tmp, 'local');
        groupId = (await createRepoGroup(localData, localStore, { name: 'Shop', members: ['ws-app'] })).id;
        await updateRepoGroup(localData, localStore, groupId, { runOn: { serverId: 'devbox' } });
        chats = new RemoteProjectChats({
            onLinksChanged: () => undefined, dataDir: localData, store: localStore,
            remoteServers: { list: () => [{ id: 'devbox', label: 'Devbox', kind: 'url', url: remote.url, addedAt: 0, updatedAt: 0, effectiveUrl: remote.url, serverIdentity: 'remote-identity' } as never] },
            peerThreads: { start: async (_identity, body) => host.create(body) },
            peers: fetchPeers(() => remote.url),
            serverIdentity: 'local-identity',
        });
        const originRpc = createRpcHandler(r => registerSandboxService(r, { host, threads: chats }));
        origin = await listen((req, res) => { if (!originRpc(req, res)) { res.statusCode = 404; res.end(); } });
    });

    afterEach(async () => {
        await new Promise<void>(resolve => remote.server.close(() => resolve()));
        await new Promise<void>(resolve => origin.server.close(() => resolve()));
        hostStore.close?.();
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    it('moves activityAt and the Running preview as the executor emits tool calls', async () => {
        const link = await chats.start(groupId, { content: 'Go' });
        await host.waitForPrepared(link.sandboxId);
        await chats.advance();
        await chats.advance();
        const workspaceId = (await host.get(link.sandboxId))!.workspaceId;
        const stale = new Date(Date.now() - 41 * 60_000);
        await hostStore.addProcess({
            id: 'queue_task-1', type: 'chat', promptPreview: 'Go', fullPrompt: 'Go', status: 'running', startTime: stale,
            lastEventAt: stale, metadata: { type: 'chat', workspaceId },
        } as AIProcess);

        const client = createCocClient(SandboxServiceDef, createCocTransport({ baseUrl: origin.url }));
        const listed = async () => {
            const [thread] = (await client.listSandboxThreads({ projectId: groupId })).threads;
            return { thread, age: Date.now() - timestampDate(thread.activityAt!).getTime() };
        };

        const before = await listed();
        expect(before.thread.chatStatus).toBe('running');
        expect(before.age).toBeGreaterThan(40 * 60_000);
        expect(before.thread.lastReplyPreview).toBe('');

        const executor = new LiveExecutor(hostStore);
        const handler = executor.toolHandler('queue_task-1');
        const ages: number[] = [];
        for (const [i, description] of ['Run the unit tests', 'Build the addon'].entries()) {
            handler({ type: 'tool-start', toolCallId: `b${i}`, toolName: 'bash', parameters: { command: 'x', description } });
            const expected = `Running: ${description}`;
            let seen = await listed();
            for (let tries = 0; tries < 40 && seen.thread.lastReplyPreview !== expected; tries += 1) {
                await new Promise(resolve => setTimeout(resolve, 100));
                seen = await listed();
            }
            expect(seen.thread.lastReplyPreview).toBe(expected);
            ages.push(seen.age);
            handler({ type: 'tool-complete', toolCallId: `b${i}`, toolName: 'bash', parameters: {}, result: 'ok' });
        }
        console.log(`observed activityAt age through ListSandboxThreads (ms): before=${before.age} during=${ages.join(',')}`);
        for (const age of ages) { expect(age).toBeLessThan(2 * 60_000); }
    });
});
