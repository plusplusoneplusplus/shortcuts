/**
 * A project with runOn = this computer ('local') starts each chat in its own
 * sandbox on this server, through the same SandboxService remote projects use,
 * even with hosting for other servers switched off.
 *
 * Real Git against local bare repos; the local queue is a stub so the queued
 * chat body is visible.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { LOCAL_SANDBOX_SERVER_ID } from '@plusplusoneplusplus/coc-client';
import { createRouter } from '../../../src/server/shared/router';
import { registerRemoteProjectChatRoutes } from '../../../src/server/sandboxes/sandbox-routes';
import { SandboxService, type SandboxGitRunner } from '../../../src/server/sandboxes/sandbox-service';
import { LOCAL_SANDBOX_LABEL, RemoteProjectChats } from '../../../src/server/sandboxes/remote-project-chats';
import { createRepoGroup, readRepoGroup } from '../../../src/server/workspaces/repo-group-workspace';
import type { Route } from '../../../src/server/types';
import { createMockProcessStore, type MockProcessStore } from '../helpers/mock-process-store';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' }).replace(/\r?\n$/, '');
}

function makeBareRepo(root: string, name: string): string {
    const work = path.join(root, `${name}-work`);
    fs.mkdirSync(work, { recursive: true });
    git(work, 'init', '-q', '-b', 'main');
    git(work, 'config', 'user.email', 'test@test.com');
    git(work, 'config', 'user.name', 'Test');
    git(work, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(work, 'README.md'), `${name}\n`);
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'init');
    const bare = path.join(root, `${name}.git`);
    execFileSync('git', ['clone', '-q', '--bare', work, bare]);
    return bare;
}

async function call(baseUrl: string, urlPath: string, method = 'GET', body?: unknown) {
    const res = await fetch(new URL(urlPath, baseUrl), {
        method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: () => JSON.parse(text) };
}

describe('local project sandboxes', () => {
    const URL_APP = 'https://git.example.test/acme/app.git';
    const URL_DOCS = 'https://git.example.test/acme/docs.git';
    let tmp: string;
    let dataDir: string;
    let store: MockProcessStore;
    let service: SandboxService;
    let hosting: boolean;
    let now: number;
    let enqueueLocalChat: ReturnType<typeof vi.fn>;
    let chats: RemoteProjectChats;
    let server: http.Server;
    let baseUrl: string;
    let groupId: string;

    beforeEach(async () => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'local-project-sandboxes-')));
        dataDir = path.join(tmp, 'data');
        const bare: Record<string, string> = { [URL_APP]: makeBareRepo(tmp, 'app'), [URL_DOCS]: makeBareRepo(tmp, 'docs') };
        const runner: SandboxGitRunner = async (args, cwd) =>
            execFileSync('git', ['-C', cwd, ...args.map(arg => bare[arg] ?? arg)], { encoding: 'utf-8' });

        store = createMockProcessStore();
        hosting = false;
        now = Date.parse('2026-12-12T00:00:00Z');
        service = new SandboxService({
            dataDir, store, isEnabled: () => hosting, maxSandboxes: () => 10, git: runner,
            now: () => new Date(now).toISOString(),
        });
        for (const [id, name, url] of [['ws-app', 'app', URL_APP], ['ws-docs', 'docs', URL_DOCS]]) {
            const rootPath = path.join(tmp, 'clones', name);
            fs.mkdirSync(rootPath, { recursive: true });
            await store.registerWorkspace({ id, name, rootPath, remoteUrl: url });
        }
        groupId = (await createRepoGroup(dataDir, store, {
            name: 'Shop', members: ['ws-app', 'ws-docs'], readOnly: { 'ws-docs': true }, runOn: { serverId: LOCAL_SANDBOX_SERVER_ID },
        })).id;

        let n = 0;
        enqueueLocalChat = vi.fn(async () => `queue_local-${++n}`);
        chats = new RemoteProjectChats({
            dataDir,
            store,
            remoteServers: { list: () => [] },
            directory: { startRemoteChat: vi.fn() },
            serverIdentity: 'local-identity',
            sandboxes: service,
            enqueueLocalChat,
        });
        const routes: Route[] = [];
        registerRemoteProjectChatRoutes(routes, chats);
        server = http.createServer(createRouter({ routes, spaHtml: '' }));
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
        baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });

    afterEach(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    async function startChat(content: string) {
        const res = await call(baseUrl, `/api/repo-groups/${groupId}/remote-chats`, 'POST', { content });
        expect(res.status).toBe(202);
        const chat = res.json().chat;
        await service.waitForPrepared(chat.sandboxId);
        await chats.advance();
        return chat;
    }

    it('stores runOn local when the project is created', () => {
        expect(readRepoGroup(dataDir, groupId)?.runOn).toEqual({ serverId: 'local' });
    });

    it('gives each chat its own local sandbox and queues it there, with hosting off', async () => {
        const first = await startChat('Fix the login bug');
        const second = await startChat('Add dark mode');
        expect(first).toMatchObject({ serverId: 'local', serverLabel: LOCAL_SANDBOX_LABEL, state: 'preparing' });

        const [a, b] = [(await service.get(first.sandboxId))!, (await service.get(second.sandboxId))!];
        expect(a.local).toBe(true);
        expect(a.status).toBe('ready');
        expect(a.origin).toEqual({ server: 'local-identity', project: groupId });
        expect(a.workspaceId).not.toBe(b.workspaceId);
        expect(a.rootPath).not.toBe(b.rootPath);
        expect(a.branch).not.toBe(b.branch);
        const app = a.repos.find(r => r.name === 'app')!;
        expect(git(app.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(a.branch);

        expect(enqueueLocalChat).toHaveBeenCalledTimes(2);
        expect(enqueueLocalChat.mock.calls[0][0]).toMatchObject({
            type: 'chat', workspaceId: a.workspaceId,
            payload: { kind: 'chat', mode: 'autopilot', prompt: 'Fix the login bug', workspaceId: a.workspaceId },
        });

        const listed = (await call(baseUrl, `/api/repo-groups/${groupId}/remote-chats`)).json().chats;
        expect(listed.map((c: { processId: string }) => c.processId).sort()).toEqual(['queue_local-1', 'queue_local-2']);
        expect(listed[0]).toMatchObject({ serverLabel: LOCAL_SANDBOX_LABEL, online: true, state: 'started', sandboxStatus: 'ready' });
        expect(listed[0]).not.toHaveProperty('baseUrl');
    });

    it('records the orchestrator that started a thread on its link', async () => {
        const thread = await chats.start(groupId, { content: 'Fix it', parentProcessId: 'queue_orch' });
        expect(thread.parentProcessId).toBe('queue_orch');
        const listed = (await call(baseUrl, `/api/repo-groups/${groupId}/remote-chats`)).json().chats;
        expect(listed.find((c: { id: string }) => c.id === thread.id)).toMatchObject({ parentProcessId: 'queue_orch' });
    });

    it('keeps refusing other servers while hosting is off', async () => {
        await expect(service.create({ repos: [{ url: URL_APP }] })).rejects.toMatchObject({ status: 403 });
    });

    it('discards a local sandbox with hosting off', async () => {
        const chat = await startChat('Go');
        const removed = await service.remove(chat.sandboxId, { force: true });
        expect(removed.status).toBe('removed');
    });

    it('passes the local limit error through with its status', async () => {
        service = new SandboxService({ dataDir, store, isEnabled: () => false, maxSandboxes: () => 0 });
        chats = new RemoteProjectChats({
            dataDir, store, remoteServers: { list: () => [] }, directory: { startRemoteChat: vi.fn() },
            serverIdentity: 'local-identity', sandboxes: service, enqueueLocalChat,
        });
        await expect(chats.start(groupId, { content: 'Go' })).rejects.toMatchObject({ status: 429 });
    });

    it('sweeps only local sandboxes while hosting is off', async () => {
        hosting = true;
        const hosted = await service.create({ repos: [{ url: URL_APP }] });
        await service.waitForPrepared(hosted.id);
        hosting = false;
        const chat = await startChat('Go');

        now += 8 * 24 * 60 * 60 * 1000;
        expect(await service.sweepIdle(7)).toEqual([chat.sandboxId]);
        expect((await service.get(hosted.id))?.status).toBe('ready');
    });
});
