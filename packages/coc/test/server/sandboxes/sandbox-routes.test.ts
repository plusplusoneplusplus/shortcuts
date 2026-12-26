/**
 * Repo sandbox host: routes + service against real Git.
 *
 * The "remote" repos are local bare repos; an injected git runner rewrites the
 * test URLs (https://git.example.test/...) to their paths at clone time, so the
 * URL check still sees network URLs while no network is used.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { sandboxClonePath as clonePath } from '@plusplusoneplusplus/coc-native';
import { createRouter } from '../../../src/server/shared/router';
import { registerSandboxRoutes } from '../helpers/sandbox-rest-routes';
import type { SandboxGitRunner } from '../../../src/server/sandboxes/sandbox-service';
import { SandboxService } from '../../helpers/sandbox-service';
import { CanvasStore } from '../../../src/server/canvas/canvas-store';
import type { Route } from '../../../src/server/types';
import { EnvironmentStore } from '@plusplusoneplusplus/coc-native';
import { createMockProcessStore, type MockProcessStore } from '../helpers/mock-process-store';
import { DocumentCollection } from '@plusplusoneplusplus/coc-native';
import { SANDBOX_CLOSED_MESSAGE, type SandboxInfo } from '@plusplusoneplusplus/coc-shared/coc';
import { FollowUpExecutor } from '../../../src/server/executors/follow-up-executor';
import { createMockSDKService } from '../../helpers/mock-sdk-service';
import { CLITaskExecutor } from '../../../src/server/queue/queue-executor-bridge';
import type { QueuedTask } from '@plusplusoneplusplus/forge';
import { RepoQueueRegistry } from '@plusplusoneplusplus/forge';
import { MultiRepoQueueRouter } from '../../../src/server/queue/multi-repo-queue-router';
import { SqliteQueuePersistence } from '../../../src/server/queue/sqlite-queue-persistence';
import { createSendMessageCapability } from '../../../src/server/processes/send-message-capability';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' }).replace(/\r?\n$/, '');
}

function makeRemote(root: string, name: string, branch = 'main'): string {
    const work = path.join(root, `${name}-work`);
    fs.mkdirSync(work, { recursive: true });
    git(work, 'init', '-q', '-b', branch);
    git(work, 'config', 'user.email', 'test@test.com');
    git(work, 'config', 'user.name', 'Test');
    git(work, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(work, 'README.md'), `${name}\n`);
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'init');
    git(work, 'tag', 'v1');
    fs.writeFileSync(path.join(work, 'CHANGES.md'), 'second\n');
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'second');
    const bare = path.join(root, `${name}.git`);
    execFileSync('git', ['clone', '-q', '--bare', work, bare]);
    return bare;
}

async function request(baseUrl: string, urlPath: string, method = 'GET', body?: unknown) {
    const res = await fetch(new URL(urlPath, baseUrl), {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: () => JSON.parse(text) };
}

describe('repo sandbox host', () => {
    let tmp: string;
    let dataDir: string;
    let remotes: Record<string, string>;
    let store: MockProcessStore;
    let service: SandboxService;
    let enabled: boolean;
    let max: number;
    let server: http.Server;
    let baseUrl: string;
    let gitCalls: string[][];
    let location: string | undefined;

    const URL_APP = 'https://git.example.test/acme/app.git';
    const URL_LIB = 'git@git.example.test:acme/lib.git';

    beforeEach(async () => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-host-')));
        dataDir = path.join(tmp, 'data');
        remotes = { [URL_APP]: makeRemote(tmp, 'app'), [URL_LIB]: makeRemote(tmp, 'lib', 'trunk') };
        store = createMockProcessStore();
        enabled = true;
        max = 10;
        gitCalls = [];
        location = undefined;
        const runner: SandboxGitRunner = async (args, cwd) => {
            gitCalls.push(args);
            const mapped = args.map(arg => remotes[arg] ?? arg);
            return execFileSync('git', ['-C', cwd, ...mapped], { encoding: 'utf-8' });
        };
        service = new SandboxService({ dataDir, store, isEnabled: () => enabled, maxSandboxes: () => max, location: () => location, git: runner });
        const routes: Route[] = [];
        registerSandboxRoutes(routes, service);
        server = http.createServer(createRouter({ routes, spaHtml: '' }));
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
        baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });

    afterEach(async () => {
        await service?.settleDeletes();
        await new Promise<void>(resolve => server.close(() => resolve()));
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    async function createReady(body: unknown) {
        const created = await request(baseUrl, '/api/sandboxes', 'POST', body);
        expect(created.status).toBe(202);
        const sandbox = created.json().sandbox;
        expect(sandbox.status).toBe('preparing');
        await service.waitForPrepared(sandbox.id);
        return (await request(baseUrl, `/api/sandboxes/${sandbox.id}`)).json().sandbox;
    }

    it('lists every sandbox with who uses it and its chats, even with hosting off', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }], available: [{ url: URL_LIB }], title: 'Fix login', origin: { server: 'laptop-id', project: 'group-shop', label: 'Laptop' } });
        await store.addProcess({ id: 'queue_1', title: 'Fix it', status: 'running', metadata: { workspaceId: sandbox.workspaceId } } as never);
        enabled = false;
        const res = await request(baseUrl, '/api/sandboxes/overview');
        expect(res.status).toBe(200);
        const [row] = res.json().sandboxes;
        expect(row).toMatchObject({
            id: sandbox.id, title: 'Fix login', status: 'ready', branch: sandbox.branch, repos: ['app'], availableRepos: ['lib'],
            // No label saved here for that server: the name it gave.
            usedBy: { local: false, server: 'laptop-id', serverLabel: 'Laptop', projectId: 'group-shop' },
        });
        expect(row.chats).toEqual([expect.objectContaining({ processId: 'queue_1', status: 'running' })]);
        expect(typeof row.activityAt).toBe('string');
    });

    it('prepares a sandbox from a saved environment: its setup commands with its variables and secrets', async () => {
        const environments = new EnvironmentStore(dataDir);
        const env = await environments.create({
            name: 'Shop',
            repos: { [URL_APP]: { command: 'npm ci' } },
            variables: { STAGE: 'test' },
            secrets: { API_KEY: 'k' },
        });
        const runs: Array<{ command: string; env?: Record<string, string> }> = [];
        const withEnv = new SandboxService({
            dataDir, store, isEnabled: () => true, maxSandboxes: () => 10,
            git: async (args, cwd) => execFileSync('git', ['-C', cwd, ...args.map(arg => remotes[arg] ?? arg)], { encoding: 'utf-8' }),
            runSetup: async (command, _cwd, setupEnv) => { runs.push({ command, env: setupEnv }); return { ok: true, output: '' }; },
            environments,
        });
        const sandbox = await withEnv.create({ repos: [{ url: URL_APP }], available: [{ url: URL_LIB }], environmentId: env.id });
        await withEnv.waitForPrepared(sandbox.id);
        expect((await withEnv.get(sandbox.id))?.environmentId).toBe(env.id);
        expect(runs).toEqual([{ command: 'npm ci', env: { STAGE: 'test', API_KEY: 'k' } }]);

        await expect(withEnv.create({ repos: [{ url: URL_APP }], environmentId: 'env_000000' })).rejects.toMatchObject({ status: 400 });
    });

    it('adds an available repo on demand through POST /:id/repos', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }], available: [{ url: URL_LIB }] });
        expect(sandbox.repos.map((r: { name: string }) => r.name)).toEqual(['app']);
        expect(sandbox.available).toEqual([{ url: URL_LIB, name: 'lib', readOnly: false }]);

        expect((await request(baseUrl, `/api/sandboxes/${sandbox.id}/repos`, 'POST', { repo: 'other' })).status).toBe(404);
        const added = await request(baseUrl, `/api/sandboxes/${sandbox.id}/repos`, 'POST', { repo: 'lib' });
        expect(added.status).toBe(201);
        expect(added.json().repo).toMatchObject({ name: 'lib', readOnly: false });
        expect(added.json().sandbox.repos.map((r: { name: string }) => r.name)).toEqual(['app', 'lib']);
        expect(execFileSync('git', ['-C', added.json().repo.path, 'branch', '--show-current'], { encoding: 'utf-8' }).trim()).toBe(sandbox.branch);
        expect((await request(baseUrl, `/api/sandboxes/${sandbox.id}/repos`, 'POST', { repo: 'lib' })).status).toBe(200);
        expect((await request(baseUrl, `/api/sandboxes/${sandbox.id}/repos`, 'POST', {})).status).toBe(400);
        enabled = false;
        expect((await request(baseUrl, `/api/sandboxes/${sandbox.id}/repos`, 'POST', { repo: 'lib' })).status).toBe(403);
    });

    it('reports capabilities whether or not hosting is on', async () => {
        enabled = false;
        const caps = (await request(baseUrl, '/api/sandboxes/capabilities')).json();
        expect(caps).toMatchObject({ enabled: false, maxSandboxes: 10, activeSandboxes: 0, maxPerRepo: 5, minFreeBytes: 0, location: path.join(dataDir, 'sandboxes') });
        expect(caps.freeBytes).toBeGreaterThan(0);
        expect((await request(baseUrl, '/api/sandboxes', 'POST', { repos: [{ url: URL_APP }] })).status).toBe(403);
        expect((await request(baseUrl, '/api/sandboxes')).status).toBe(403);
    });

    it('reports manager status, with the cache once a repo is cloned', async () => {
        enabled = false;
        expect((await request(baseUrl, '/api/sandboxes/status')).json()).toMatchObject({ version: 1, state: 'hosting-off', enabled: false, cachedRepos: [] });
        // Hosting off doesn't block this server's own projects.
        expect(await service.status({ forThisServer: true })).toMatchObject({ state: 'ok', enabled: true });
        enabled = true;
        await createReady({ repos: [{ url: URL_APP }] });
        const status = (await request(baseUrl, '/api/sandboxes/status')).json();
        expect(status).toMatchObject({ state: 'ok', capacity: { max: 10, active: 1, parked: 0 } });
        expect(status.cachedRepos.map((entry: { repo: string }) => entry.repo)).toHaveLength(1);
    });

    it('clones each URL once and makes a worktree set on one branch', async () => {
        const sandbox = await createReady({
            title: 'Fix login',
            repos: [{ url: URL_APP }, { url: URL_LIB, readOnly: true }],
            origin: { server: 'srv-1', project: 'group-a' },
        });

        expect(sandbox.status).toBe('ready');
        expect(sandbox.branch).toMatch(/^coc\/fix-login-[0-9a-f]{8}$/);
        expect(sandbox.workspaceId).toBe(`sandbox-${sandbox.id}`);
        expect(sandbox.rootPath).toBe(path.join(dataDir, 'sandboxes', sandbox.id));
        const [app, lib] = sandbox.repos;
        expect(app).toMatchObject({ name: 'app', path: path.join(sandbox.rootPath, 'app'), readOnly: false });
        expect(lib).toMatchObject({ name: 'lib', path: path.join(sandbox.rootPath, 'lib'), readOnly: true });

        // Writable repo: on the sandbox branch, at the default branch's tip.
        expect(git(app.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(sandbox.branch);
        expect(app.baseSha).toBe(git(remotes[URL_APP], 'rev-parse', 'main'));
        expect(fs.existsSync(path.join(app.path, 'CHANGES.md'))).toBe(true);
        // Read-only repo: detached at its own default branch (trunk).
        expect(git(lib.path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD');
        expect(lib.baseSha).toBe(git(remotes[URL_LIB], 'rev-parse', 'trunk'));

        // Hidden workspace registered for the queue.
        expect(store.registerWorkspace).toHaveBeenCalledWith({
            id: sandbox.workspaceId, name: 'Fix login', rootPath: sandbox.rootPath, virtual: true,
        });

        // Shared bare clones live under sandboxes/repos/<name>-<hash>.git.
        expect(fs.existsSync(path.join(clonePath(path.join(dataDir, 'sandboxes'), URL_APP), 'HEAD'))).toBe(true);

        // A second sandbox fetches instead of cloning again.
        const clonesBefore = gitCalls.filter(args => args[0] === 'clone').length;
        const second = await createReady({ repos: [{ url: URL_APP, baseRef: 'v1' }] });
        expect(gitCalls.filter(args => args[0] === 'clone').length).toBe(clonesBefore);
        expect(second.title).toBe('app');
        expect(second.repos[0].baseSha).toBe(git(remotes[URL_APP], 'rev-parse', 'v1^{commit}'));
        expect(fs.existsSync(path.join(second.repos[0].path, 'CHANGES.md'))).toBe(false);

        // Listing by origin.
        const listed = (await request(baseUrl, '/api/sandboxes?origin=srv-1:group-a')).json().sandboxes;
        expect(listed.map((s: { id: string }) => s.id)).toEqual([sandbox.id]);
        expect((await request(baseUrl, '/api/sandboxes')).json().sandboxes).toHaveLength(2);
    });

    it('lists the chats queued into a sandbox', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }] });
        await store.addProcess({ id: 'p1', title: 'Fix it', status: 'completed', metadata: { workspaceId: sandbox.workspaceId } } as any);
        await store.addProcess({ id: 'p2', status: 'completed', metadata: { workspaceId: 'other' } } as any);
        const got = (await request(baseUrl, `/api/sandboxes/${sandbox.id}`)).json().sandbox;
        expect(got.chats).toEqual([{ processId: 'p1', title: 'Fix it', status: 'completed' }]);
    });

    it('lists the artifacts each chat in the sandbox saved, newest first', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }] });
        await store.addProcess({ id: 'p1', title: 'Plan it', status: 'completed', metadata: { workspaceId: sandbox.workspaceId } } as any);
        await store.addProcess({ id: 'p2', title: 'Other', status: 'completed', metadata: { workspaceId: sandbox.workspaceId } } as any);
        const canvases = new CanvasStore(dataDir);
        canvases.createCanvas({ workspaceId: sandbox.workspaceId, title: 'Plan', content: '# Plan', processId: 'p1' });
        await new Promise(resolve => setTimeout(resolve, 5));
        canvases.createCanvas({ workspaceId: sandbox.workspaceId, title: 'Mock', content: '<p>hi</p>', type: 'html', processId: 'p1' });
        canvases.createCanvas({ workspaceId: 'elsewhere', title: 'Not here', content: 'x', processId: 'p1' });
        const chats = (await request(baseUrl, `/api/sandboxes/${sandbox.id}`)).json().sandbox.chats as Array<{ processId: string; artifacts?: unknown[] }>;
        expect(chats.find(c => c.processId === 'p1')?.artifacts).toEqual([
            { id: expect.any(String), title: 'Mock', kind: 'html', updatedAt: expect.any(String) },
            { id: expect.any(String), title: 'Plan', kind: 'markdown', updatedAt: expect.any(String) },
        ]);
        expect(chats.find(c => c.processId === 'p2')?.artifacts).toBeUndefined();
    });

    it('retains artifacts and their revisions across normal sandbox cleanup and store reload, until explicit purge', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }, { url: URL_LIB }] });
        await store.addProcess({ id: 'report-chat', type: 'chat', promptPreview: 'Report', startTime: new Date(), status: 'completed', metadata: { workspaceId: sandbox.workspaceId } });
        const canvases = new CanvasStore(dataDir);
        const report = canvases.createCanvas({ workspaceId: sandbox.workspaceId, title: 'Recovery', type: 'markdown', content: '# First', processId: 'report-chat' });
        canvases.updateCanvas(sandbox.workspaceId, report.id, { content: '# Retained', editor: 'ai' });
        expect((await request(baseUrl, `/api/sandboxes/${sandbox.id}`, 'DELETE')).status).toBe(200);
        expect(fs.existsSync(sandbox.rootPath)).toBe(false);
        const reloaded = new CanvasStore(dataDir);
        expect(reloaded.getCanvas(sandbox.workspaceId, report.id)).toMatchObject({ content: '# Retained', revision: 2, processId: 'report-chat' });
        expect(reloaded.getVersion(sandbox.workspaceId, report.id, 1)?.content).toBe('# First');
        expect((await request(baseUrl, `/api/sandboxes/${sandbox.id}?purge=true`, 'DELETE')).status).toBe(200);
        expect(new CanvasStore(dataDir).getCanvas(sandbox.workspaceId, report.id)).toBeNull();
    });

    describe('thread row reply preview', () => {
        const user = (content: string, turnIndex: number) => ({ role: 'user', content, timestamp: new Date(), turnIndex, timeline: [] });
        const tool = (name: string, id: string) => [
            { type: 'tool-start', timestamp: new Date(), toolCall: { id, name, status: 'running' } },
            { type: 'tool-complete', timestamp: new Date(), toolCall: { id, name, status: 'completed', result: `${name} output: secret tool text` } },
        ];
        const text = (content: string) => ({ type: 'content', timestamp: new Date(), content });
        const reply = (turnIndex: number, timeline: unknown[], extra: Record<string, unknown> = {}) => ({
            role: 'assistant', timestamp: new Date(), turnIndex, timeline,
            content: timeline.map(item => (item as { content?: string }).content ?? '').join(''), ...extra,
        });
        const longProgress = 'Re-reading the PR before touching anything. PR identity, branch names and head f0350da match. '.repeat(12);
        const priorRun = [user('First ask', 0), reply(1, [text('Earlier run answer.')])];
        const latestRun = (timeline: unknown[], extra?: Record<string, unknown>) => [...priorRun, user('Fix it', 2), reply(3, timeline, extra)];
        const finished = [
            text(longProgress), ...tool('Bash', 't1'),
            text('Investigating the remote-chats and sandbox-removal code paths.'), ...tool('Edit', 't2'),
            text('Done: PR #42 merged. The fix is in `thread-final-reply.ts`.'),
            ...tool('mcp__coc_llm_tools__suggest_follow_ups', 't3'), text(''),
        ];

        async function chatsOf(sandboxId: string) {
            return (await request(baseUrl, `/api/sandboxes/${sandboxId}`)).json().sandbox.chats as Array<Record<string, unknown>>;
        }

        it('shows a finished run\'s final answer, not its progress, tool output or an earlier run', async () => {
            const sandbox = await createReady({ repos: [{ url: URL_APP }] });
            await store.addProcess({ id: 'done', status: 'completed', metadata: { workspaceId: sandbox.workspaceId }, conversationTurns: latestRun(finished) } as never);
            const [chat] = await chatsOf(sandbox.id);
            expect(chat.lastReplyPreview).toBe('Done: PR #42 merged. The fix is in thread-final-reply.ts.');
        });

        it('reads only a bounded owner-scoped page for a long finished chat', async () => {
            const sandbox = await createReady({ repos: [{ url: URL_APP }] });
            const older = Array.from({ length: 1000 }, (_, i) => i % 2 ? reply(i, [text('Old answer.')]) : user('Old request', i));
            await store.addProcess({
                id: 'long-history', status: 'completed', metadata: { workspaceId: sandbox.workspaceId },
                conversationTurns: [...older, user('Latest request', 1000), reply(1001, finished)],
            } as never);
            vi.mocked(store.getProcessHistory).mockClear();
            store.getConversationTurns = vi.fn(async () => { throw new Error('preview must not load full history'); });
            expect((await chatsOf(sandbox.id))[0].lastReplyPreview).toContain('PR #42 merged');
            expect(store.getProcessHistory).toHaveBeenCalledExactlyOnceWith('long-history', sandbox.workspaceId, {
                limit: 4, light: true, beforeTurnIndex: undefined,
            });
            expect(store.getConversationTurns).not.toHaveBeenCalled();
            await chatsOf(sandbox.id);
            expect(store.getProcessHistory).toHaveBeenCalledTimes(1);
        });

        it.each([false, true])('pages past non-response turns without crossing a new request (newRequest=%s)', async newRequest => {
            const sandbox = await createReady({ repos: [{ url: URL_APP }] });
            const skipped = Array.from({ length: 10 }, (_, i) => reply(i + 4, [text('Not a final reply.')],
                i % 2 ? { historical: true } : { displayOnly: true }));
            await store.addProcess({
                id: 'skipped-tail', status: 'completed', metadata: { workspaceId: sandbox.workspaceId },
                conversationTurns: [...latestRun(finished), ...(newRequest ? [user('Not answered yet', 4)] : []),
                    ...skipped.map((turn, i) => ({ ...turn, turnIndex: i + (newRequest ? 5 : 4) }))],
            } as never);
            vi.mocked(store.getProcessHistory).mockClear();
            const [chat] = await chatsOf(sandbox.id);
            if (newRequest) {expect(chat.lastReplyPreview).toBeUndefined();}
            else {expect(chat.lastReplyPreview).toContain('PR #42 merged');}
            expect(store.getProcessHistory).toHaveBeenCalledTimes(3);
            for (const [id, owner, options] of vi.mocked(store.getProcessHistory).mock.calls) {
                expect([id, owner, options?.limit, options?.light]).toEqual(['skipped-tail', sandbox.workspaceId, 4, true]);
            }
        });

        it('reads the reply that messages were steered into, past a page of steered turns', async () => {
            const sandbox = await createReady({ repos: [{ url: URL_APP }] });
            const steers = Array.from({ length: 5 }, (_, i) => `steer-${i}`);
            const marker = (steeringId: string) => ({ type: 'steering', timestamp: new Date(), steeringId });
            await store.addProcess({
                id: 'steered', status: 'completed', metadata: { workspaceId: sandbox.workspaceId },
                conversationTurns: [...latestRun([...steers.map(marker), ...finished]),
                    ...steers.map((steeringId, i) => ({ ...user(`More ${i}`, 4 + i), timeline: [marker(steeringId)], optimisticId: steeringId, steered: true }))],
            } as never);
            const [chat] = await chatsOf(sandbox.id);
            expect(chat.lastReplyPreview).toBe('Done: PR #42 merged. The fix is in thread-final-reply.ts.');
        });

        it('keeps a running chat\'s current reply and live status', async () => {
            const sandbox = await createReady({ repos: [{ url: URL_APP }] });
            await store.addProcess({
                id: 'live', status: 'running', metadata: { workspaceId: sandbox.workspaceId, liveStatus: { text: 'Running tests' } },
                conversationTurns: latestRun([text('Investigating the code paths.'), ...tool('Bash', 't1')], { streaming: true }),
            } as never);
            const [chat] = await chatsOf(sandbox.id);
            expect(chat).toMatchObject({ status: 'running', liveStatus: 'Running tests', lastReplyPreview: 'Investigating the code paths.' });
        });

        it('shows no preview when the finished run has no final answer', async () => {
            const sandbox = await createReady({ repos: [{ url: URL_APP }] });
            await store.addProcess({ id: 'tool-last', status: 'completed', metadata: { workspaceId: sandbox.workspaceId },
                conversationTurns: latestRun([text(longProgress), ...tool('Bash', 't1')]) } as never);
            await store.addProcess({ id: 'broke', status: 'failed', error: 'Provider crashed', metadata: { workspaceId: sandbox.workspaceId },
                conversationTurns: latestRun([text('Halfway through the fix.')], { interrupted: true }) } as never);
            await store.addProcess({ id: 'stopped', status: 'cancelled', metadata: { workspaceId: sandbox.workspaceId },
                conversationTurns: [...priorRun, user('Fix it', 2)] } as never);
            const chats = await chatsOf(sandbox.id);
            expect(chats).toHaveLength(3);
            for (const chat of chats) expect(chat.lastReplyPreview).toBeUndefined();
        });

        it('truncates a long final answer like other reply previews', async () => {
            const sandbox = await createReady({ repos: [{ url: URL_APP }] });
            const answer = 'Final answer word. '.repeat(40);
            await store.addProcess({ id: 'long', status: 'completed', metadata: { workspaceId: sandbox.workspaceId },
                conversationTurns: latestRun([text(longProgress), ...tool('Bash', 't1'), text(answer)]) } as never);
            const [chat] = await chatsOf(sandbox.id);
            expect(chat.lastReplyPreview).toBe(answer.replace(/\s+/g, ' ').trim().slice(0, 200).trimEnd());
        });

        it('follows the latest run when a finished chat runs again', async () => {
            const sandbox = await createReady({ repos: [{ url: URL_APP }] });
            await store.addProcess({ id: 'again', status: 'completed', endTime: new Date('2026-12-15T01:00:00Z'), lastEventAt: new Date('2026-12-15T01:00:00Z'),
                metadata: { workspaceId: sandbox.workspaceId }, conversationTurns: latestRun(finished) } as never);
            expect((await chatsOf(sandbox.id))[0].lastReplyPreview).toContain('PR #42 merged');
            const turns = [...latestRun(finished), user('One more thing', 4), reply(5, [text('Checking.'), ...tool('Bash', 't9'), text('Second run answer.')])];
            await store.updateProcess('again', { status: 'completed', endTime: new Date('2026-12-15T02:00:00Z'), lastEventAt: new Date('2026-12-15T02:00:00Z'), conversationTurns: turns } as never);
            expect((await chatsOf(sandbox.id))[0].lastReplyPreview).toBe('Second run answer.');
        });
    });

    it('marks the sandbox failed when a base ref does not resolve', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP, baseRef: 'no-such-branch' }] });
        expect(sandbox.status).toBe('failed');
        expect(sandbox.error).toContain('no-such-branch');
        expect(store.registerWorkspace).not.toHaveBeenCalled();
    });

    it.each([
        [{}, 'at least one repo'],
        [{ repos: [{ url: '/srv/repos/app' }] }, 'local paths'],
        [{ repos: [{ url: 'file:///srv/app' }] }, 'not allowed'],
        [{ repos: [{ url: URL_APP, baseRef: '--upload-pack=x' }] }, 'must not start with "-"'],
        [{ repos: [{ url: URL_APP }], origin: { project: 'p' } }, 'origin.server'],
    ])('refuses a bad request %#', async (body, message) => {
        const res = await request(baseUrl, '/api/sandboxes', 'POST', body);
        expect(res.status).toBe(400);
        expect(res.json().error).toContain(message);
        expect(fs.existsSync(path.join(dataDir, 'sandboxes'))).toBe(false);
    });

    it('names repos with the same last segment apart', async () => {
        remotes['https://other.example.test/x/app'] = remotes[URL_APP];
        const sandbox = await createReady({ repos: [{ url: URL_APP }, { url: 'https://other.example.test/x/app' }] });
        expect(sandbox.repos.map((r: { name: string }) => r.name)).toEqual(['app', 'app-2']);
    });

    it('refuses new sandboxes past the cap', async () => {
        max = 1;
        await createReady({ repos: [{ url: URL_APP }] });
        const res = await request(baseUrl, '/api/sandboxes', 'POST', { repos: [{ url: URL_APP }] });
        expect(res.status).toBe(429);
    });

    it('closes (parks) a sandbox keeping its branch and work, and a chat turn brings it back', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }] });
        const clone = clonePath(path.join(dataDir, 'sandboxes'), URL_APP);
        fs.writeFileSync(path.join(sandbox.repos[0].path, 'wip.txt'), 'wip\n');
        await store.addProcess({ id: 'chat1', status: 'failed', startTime: new Date('2026-12-01'), metadata: { workspaceId: sandbox.workspaceId } } as never);

        const parked = await request(baseUrl, `/api/sandboxes/${sandbox.id}/park`, 'POST');
        expect(parked.status).toBe(200);
        expect(parked.json().sandbox.status).toBe('parked');
        expect(fs.existsSync(sandbox.rootPath)).toBe(false);
        expect(git(clone, 'branch', '--list', sandbox.branch)).toContain(sandbox.branch);
        // Its chats leave the Inbox: they are marked resolved.
        expect((await store.getProcess('chat1'))?.metadata).toMatchObject({ threadResolution: { resolved: true } });
        // Closing again is a no-op.
        expect((await request(baseUrl, `/api/sandboxes/${sandbox.id}/park`, 'POST')).json().sandbox.status).toBe('parked');

        await service.ensureReadyForWorkspace('not-a-sandbox');
        await service.ensureReadyForWorkspace(sandbox.workspaceId);
        expect((await request(baseUrl, `/api/sandboxes/${sandbox.id}`)).json().sandbox.status).toBe('ready');
        expect(fs.readFileSync(path.join(sandbox.repos[0].path, 'wip.txt'), 'utf-8')).toBe('wip\n');
    });

    it('refuses to bring back a removed sandbox whose branch was never pushed', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }] });
        await store.addProcess({ id: 'chat2', status: 'completed', startTime: new Date('2026-12-01'), metadata: { workspaceId: sandbox.workspaceId } } as never);
        expect((await request(baseUrl, `/api/sandboxes/${sandbox.id}?force=true`, 'DELETE')).status).toBe(200);
        expect((await store.getProcess('chat2'))?.metadata).toMatchObject({ threadResolution: { resolved: true } });
        await expect(service.ensureReadyForWorkspace(sandbox.workspaceId)).rejects.toMatchObject({ status: 410, message: SANDBOX_CLOSED_MESSAGE });
    });

    it('refuses a send to a chat whose sandbox record and folder are gone, and queues nothing', async () => {
        const workspaceId = 'sandbox-sbgone000000001';
        await store.addProcess({ id: 'gone-chat', type: 'chat', status: 'completed', startTime: new Date(), promptPreview: '',
            workingDirectory: path.join(tmp, 'sandboxes', 'sbgone000000001', 'app'), sdkSessionId: 'old-session',
            metadata: { type: 'chat', workspaceId, mode: 'autopilot' } });
        const registry = new RepoQueueRegistry();
        const router = new MultiRepoQueueRouter(registry, store, { autoStart: false, aiService: createMockSDKService().service });
        try {
            router.setChatWorkspacePreparer(id => service.ensureReadyForWorkspace(id));
            const post = createSendMessageCapability(store, router, id => service.ensureReadyForWorkspace(id));
            for (const deliveryMode of ['enqueue', 'steer'] as const) {
                await expect(post({ processId: 'gone-chat', content: 'Collect the evidence', deliveryMode }))
                    .rejects.toMatchObject({ statusCode: 410, code: 'SANDBOX_CLOSED', message: SANDBOX_CLOSED_MESSAGE });
            }
            expect([...registry.getAllQueues().values()].flatMap(queue => queue.getQueued())).toHaveLength(0);
            expect((await store.getProcess('gone-chat'))?.pendingMessages ?? []).toHaveLength(0);
        } finally {
            router.dispose();
        }
    });

    it('coalesces concurrent restoration and preserves an existing ready checkout', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }, { url: URL_LIB, readOnly: true }] });
        fs.writeFileSync(path.join(sandbox.repos[0].path, 'saved.txt'), 'pending work');
        await service.park(sandbox.id);
        const before = gitCalls.filter(args => args[0] === 'worktree' && args[1] === 'add').length;
        const restored = await Promise.all(Array.from({ length: 3 }, () => service.ensureReadyForWorkspace(sandbox.workspaceId)));
        expect(restored.every(record => record?.id === sandbox.id && record.status === 'ready')).toBe(true);
        expect(gitCalls.filter(args => args[0] === 'worktree' && args[1] === 'add')).toHaveLength(before + 2);
        expect(fs.readFileSync(path.join(sandbox.repos[0].path, 'saved.txt'), 'utf8')).toBe('pending work');
        const calls = gitCalls.length;
        enabled = false;
        await service.ensureReadyForWorkspace(sandbox.workspaceId);
        expect(gitCalls).toHaveLength(calls);
        expect(git(sandbox.repos[0].path, 'branch', '--show-current')).toBe(sandbox.branch);
        expect(git(sandbox.repos[1].path, 'rev-parse', 'HEAD')).toBe(sandbox.repos[1].baseSha);
    });

    it.each(['resume', 'switch', 'restart', 'retry'] as const)('executes a %s in the moved restored checkout, retaining chat identity and history', async continuation => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }] });
        fs.writeFileSync(path.join(sandbox.repos[0].path, 'saved.txt'), 'preserved');
        const history = [{ role: 'user' as const, content: 'Keep my history', timestamp: new Date(), turnIndex: 0, timeline: [] }];
        await store.addProcess({
            id: 'moved-chat', type: 'chat', status: 'completed', startTime: new Date(), promptPreview: 'History',
            workingDirectory: sandbox.repos[0].path, sdkSessionId: 'original-session', conversationTurns: history,
            metadata: { type: 'chat', workspaceId: sandbox.workspaceId, provider: 'copilot', mode: 'autopilot' },
        });
        await service.park(sandbox.id);
        // Parking deletes the old checkout in the background; on Windows its
        // open handles make the rename below fail with EPERM until it ends.
        await service.settleDeletes();
        const records = new DocumentCollection<SandboxInfo>(store.getDatabase(), 'sandboxes');
        const parked = records.get('_server', sandbox.id)!;
        const moved = path.join(tmp, 'relocated');
        fs.renameSync(path.dirname(sandbox.rootPath), moved);
        records.put('_server', sandbox.id, { ...parked, rootPath: path.join(moved, sandbox.id) });
        const expected = path.join(moved, sandbox.id, sandbox.repos[0].name);
        const sdk = createMockSDKService();
        const resolveSkillConfig = vi.fn(async (_ws: string | undefined, cwd?: string) => {
            expect(cwd).toBe(expected);
            expect(fs.existsSync(cwd!)).toBe(true);
            return {};
        });
        sdk.mockSendMessage.mockImplementation(async options => {
            expect(options.workingDirectory).toBe(expected);
            const gitRoot = fs.realpathSync.native(git(options.workingDirectory!, 'rev-parse', '--show-toplevel'));
            expect(path.relative(fs.realpathSync.native(expected), gitRoot)).toBe('');
            expect(git(options.workingDirectory!, 'branch', '--show-current')).toBe(sandbox.branch);
            expect(fs.readFileSync(path.join(options.workingDirectory!, 'saved.txt'), 'utf8')).toBe('preserved');
            expect(options.sessionId).toBe(continuation === 'resume' || continuation === 'restart' ? 'original-session' : undefined);
            return { success: true, response: 'Restored', sessionId: continuation === 'restart' ? 'original-session' : 'continued-session' };
        });
        const runtime = {
            prepareChatWorkspace: vi.fn((workspaceId: string | undefined) => service.ensureReadyForWorkspace(workspaceId)),
            resolveAiServiceForProvider: () => sdk.service,
        };
        const executor = new FollowUpExecutor(store, {
            aiService: sdk.service, resolveSkillConfig, resolveWorkspaceIdForPath: async () => sandbox.workspaceId,
            runtime,
        });
        if (continuation === 'restart' || continuation === 'retry') {
            const queued = new CLITaskExecutor(store, { aiService: sdk.service, runtime });
            const task: QueuedTask = {
                id: 'retry-turn', type: 'chat', status: 'running', priority: 'normal', createdAt: Date.now(),
                repoId: sandbox.workspaceId, config: {},
                payload: {
                    kind: 'chat', mode: 'autopilot', prompt: 'Continue', workspaceId: sandbox.workspaceId,
                    workingDirectory: sandbox.repos[0].path, folderPath: continuation === 'retry' ? tmp : sandbox.repos[0].path,
                    ...(continuation === 'restart' ? { processId: 'moved-chat', resumeSessionId: 'original-session' }
                        : { restartedFrom: 'moved-chat' }),
                },
            };
            const result = await queued.execute(task);
            expect(result.success, result.error?.message).toBe(true);
            expect(task.payload).toMatchObject({ workingDirectory: expected, folderPath: continuation === 'retry' ? tmp : expected });
            if (continuation === 'retry') {
                expect(await store.getProcess('queue_retry-turn')).toMatchObject({ workingDirectory: expected, status: 'completed' });
            }
        } else {
            await executor.executeFollowUp('moved-chat', 'Continue', undefined, 'autopilot',
                undefined, undefined, undefined, undefined, undefined, undefined, undefined,
                continuation === 'switch' ? { requestedProvider: 'codex' } : undefined);
            expect(resolveSkillConfig).toHaveBeenCalledOnce();
        }
        expect(sdk.mockSendMessage).toHaveBeenCalledOnce();
        expect(runtime.prepareChatWorkspace).toHaveBeenCalledExactlyOnceWith(sandbox.workspaceId);
        const current = await store.getProcess('moved-chat');
        expect(current?.error).toBeUndefined();
        expect(current).toMatchObject({ id: 'moved-chat', workingDirectory: expected, status: 'completed',
            metadata: { workspaceId: sandbox.workspaceId } });
        expect(current?.conversationTurns?.[0]).toMatchObject(history[0]);
        expect((await store.getWorkspaces()).find(ws => ws.id === sandbox.workspaceId)?.rootPath).toBe(path.join(moved, sandbox.id));
        expect(records.get('_server', sandbox.id)?.repos[0].path).toBe(expected);
        expect(fs.existsSync(sandbox.rootPath)).toBe(false);
    });

    it('revives a removed sandbox from its pushed branch under the same identity', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }] });
        git(sandbox.repos[0].path, 'push', 'origin', sandbox.branch);
        await service.remove(sandbox.id, { force: true });
        expect(fs.existsSync(sandbox.rootPath)).toBe(false);
        const restored = await service.ensureReadyForWorkspace(sandbox.workspaceId);
        expect(restored).toMatchObject({ id: sandbox.id, workspaceId: sandbox.workspaceId, status: 'ready' });
        expect(git(sandbox.repos[0].path, 'branch', '--show-current')).toBe(sandbox.branch);
    });

    it('restores a cross-chat send_message before queue admission and persists the new owner routing', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }] });
        await store.addProcess({ id: 'target', type: 'chat', status: 'completed', startTime: new Date(), promptPreview: '',
            workingDirectory: sandbox.rootPath, sdkSessionId: 'target-session',
            metadata: { type: 'chat', workspaceId: sandbox.workspaceId, mode: 'autopilot' } });
        const sdk = createMockSDKService();
        const registry = new RepoQueueRegistry();
        const router = new MultiRepoQueueRouter(registry, store, { autoStart: false, aiService: sdk.service });
        const persistence = new SqliteQueuePersistence(router, store.getDatabase());
        try {
            router.registerRepoId(sandbox.workspaceId, sandbox.rootPath);
            const previousBridge = router.getOrCreateBridge(sandbox.rootPath);
            const queue = registry.getQueueForRepo(sandbox.rootPath);
            queue.pause();
            await service.park(sandbox.id);
            const records = new DocumentCollection<SandboxInfo>(store.getDatabase(), 'sandboxes');
            const parked = records.get('_server', sandbox.id)!;
            const location = path.join(tmp, 'moved-host');
            fs.renameSync(path.dirname(sandbox.rootPath), location);
            const root = path.join(location, sandbox.id);
            records.put('_server', sandbox.id, { ...parked, rootPath: root });
            router.setChatWorkspacePreparer(workspaceId => service.ensureReadyForWorkspace(workspaceId));
            const post = createSendMessageCapability(store, router);
            expect(await post({ processId: 'target', content: 'Other thread finished', deliveryMode: 'enqueue' })).toMatchObject({ delivery: 'queued' });
            expect(router.getBridgeByRepoId(sandbox.workspaceId)).toBe(previousBridge);
            expect(registry.getQueueForRepo(root)).toBe(queue);
            expect(queue.isPaused()).toBe(true);
            expect(queue.getQueued()).toHaveLength(1);
            expect(queue.getQueued()[0].payload).toMatchObject({ workingDirectory: root, processId: 'target' });
            expect(store.getDatabase().prepare('SELECT root_path FROM queue_repo_paths WHERE repo_id = ?')
                .get(sandbox.workspaceId)).toEqual({ root_path: root });
            expect(fs.existsSync(root)).toBe(true);
            expect(fs.existsSync(sandbox.rootPath)).toBe(false);
            expect(sdk.mockSendMessage).not.toHaveBeenCalled();
        } finally {
            persistence.dispose();
            router.dispose();
        }
    });

    it('prepares once at admission and again at dispatch when the admitted checkout was parked', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }] });
        const sdk = createMockSDKService();
        sdk.mockSendMessage.mockResolvedValue({ success: true, response: 'Restored', sessionId: 'session' });
        const prepareChatWorkspace = vi.fn((workspaceId: string | undefined) => service.ensureReadyForWorkspace(workspaceId));
        const runtime = { prepareChatWorkspace };
        const registry = new RepoQueueRegistry();
        const router = new MultiRepoQueueRouter(registry, store, { autoStart: false, aiService: sdk.service, runtime });
        try {
            router.registerRepoId(sandbox.workspaceId, sandbox.rootPath);
            await router.enqueue({
                type: 'chat', priority: 'normal', config: {}, repoId: sandbox.workspaceId,
                payload: { kind: 'chat', mode: 'autopilot', prompt: 'Run', workspaceId: sandbox.workspaceId, workingDirectory: sandbox.repos[0].path },
            });
            const [task] = registry.getQueueForRepo(sandbox.rootPath).getQueued();
            expect(prepareChatWorkspace).toHaveBeenCalledOnce();
            await service.park(sandbox.id);
            expect(fs.existsSync(sandbox.rootPath)).toBe(false);
            const queued = new CLITaskExecutor(store, { aiService: sdk.service, runtime });
            const result = await queued.execute(task);
            expect(result.success, result.error?.message).toBe(true);
            expect(prepareChatWorkspace).toHaveBeenCalledTimes(2);
            expect(sdk.mockSendMessage).toHaveBeenCalledOnce();
            expect(sdk.mockSendMessage.mock.calls[0][0].workingDirectory).toBe(sandbox.repos[0].path);
            expect(fs.existsSync(sandbox.repos[0].path)).toBe(true);
        } finally {
            router.dispose();
        }
    });

    it('validates every saved process path before publishing any rebinding', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }] });
        for (const [id, workingDirectory] of [['valid', sandbox.repos[0].path], ['foreign', tmp]]) {
            await store.addProcess({ id, type: 'chat', status: 'completed', startTime: new Date(), promptPreview: '',
                workingDirectory, metadata: { type: 'chat', workspaceId: sandbox.workspaceId } });
        }
        const records = new DocumentCollection<SandboxInfo>(store.getDatabase(), 'sandboxes');
        const record = records.get('_server', sandbox.id)!;
        const root = path.join(tmp, 'relocated', sandbox.id);
        fs.mkdirSync(path.dirname(root), { recursive: true });
        fs.renameSync(sandbox.rootPath, root);
        records.put('_server', sandbox.id, { ...record, rootPath: root });
        const updateProcess = vi.spyOn(store, 'updateProcess');
        await expect(service.ensureReadyForWorkspace(sandbox.workspaceId)).rejects.toThrow('does not belong');
        expect(updateProcess).not.toHaveBeenCalled();
        expect((await store.getWorkspaces()).find(ws => ws.id === sandbox.workspaceId)?.rootPath).toBe(sandbox.rootPath);
        expect(records.get('_server', sandbox.id)?.repos[0].path).toBe(sandbox.repos[0].path);
    });

    it.each(['direct', 'queued'])('never hands a provider the missing folder of a closed sandbox (%s)', async execution => {
        const workspaceId = 'sandbox-sbgone000000002';
        const gone = path.join(tmp, 'sandboxes', 'sbgone000000002', 'app');
        await store.addProcess({ id: 'closed-chat', type: 'chat', status: 'completed', startTime: new Date(), promptPreview: '',
            workingDirectory: gone, sdkSessionId: 'old', metadata: { type: 'chat', workspaceId, mode: 'autopilot' } });
        const sdk = createMockSDKService();
        const executor = new FollowUpExecutor(store, { aiService: sdk.service, resolveSkillConfig: async () => ({}), resolveWorkspaceIdForPath: async () => workspaceId });
        const run = execution === 'direct'
            ? executor.executeFollowUp('closed-chat', 'Continue', undefined, 'autopilot')
            : new CLITaskExecutor(store, { aiService: sdk.service }).execute({
                id: 'closed-turn', type: 'chat', status: 'running', priority: 'normal', createdAt: Date.now(), config: {},
                payload: { kind: 'chat', mode: 'autopilot', processId: 'closed-chat', prompt: 'Continue', workspaceId, workingDirectory: gone },
            });
        await expect(run).rejects.toThrow(SANDBOX_CLOSED_MESSAGE);
        expect(sdk.mockSendMessage).not.toHaveBeenCalled();
        expect(await store.getProcess('closed-chat')).toMatchObject({ status: 'failed', error: SANDBOX_CLOSED_MESSAGE });
    });

    it.each(['direct', 'queued'])('rejects %s execution with missing checkouts or foreign saved paths without an empty-folder fallback', async execution => {
        await expect(service.ensureReadyForWorkspace('sandbox-missing')).rejects.toMatchObject({ status: 410, message: SANDBOX_CLOSED_MESSAGE });
        const sandbox = await createReady({ repos: [{ url: URL_APP }] });
        await store.addProcess({ id: 'foreign-path', type: 'chat', status: 'completed', startTime: new Date(),
            promptPreview: '', workingDirectory: tmp, metadata: { type: 'chat', workspaceId: sandbox.workspaceId } });
        await expect(service.ensureReadyForWorkspace(sandbox.workspaceId)).rejects.toThrow('does not belong');
        await store.updateProcess('foreign-path', { workingDirectory: sandbox.rootPath });
        fs.rmSync(sandbox.repos[0].path, { recursive: true, force: true });
        const sdk = createMockSDKService();
        const runtime = { prepareChatWorkspace: (workspaceId: string | undefined) => service.ensureReadyForWorkspace(workspaceId) };
        const executor = new FollowUpExecutor(store, {
            aiService: sdk.service, resolveSkillConfig: async () => ({}), resolveWorkspaceIdForPath: async () => sandbox.workspaceId,
            runtime,
        });
        const run = execution === 'direct'
            ? executor.executeFollowUp('foreign-path', 'Continue', undefined, 'autopilot')
            : new CLITaskExecutor(store, { aiService: sdk.service, runtime }).execute({
                id: 'missing-checkout', type: 'chat', status: 'running', priority: 'normal', createdAt: Date.now(), config: {},
                payload: { kind: 'chat', mode: 'autopilot', processId: 'foreign-path', prompt: 'Continue', workspaceId: sandbox.workspaceId },
            });
        await expect(run).rejects.toThrow('missing or inaccessible');
        expect(sdk.mockSendMessage).not.toHaveBeenCalled();
        expect((await store.getProcess('foreign-path'))?.status).toBe('failed');
        expect(fs.existsSync(sandbox.repos[0].path)).toBe(false);
    });

    it('recovers a ready record whose entire checkout vanished from its retained branch', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }] });
        const head = git(sandbox.repos[0].path, 'rev-parse', 'HEAD');
        fs.rmSync(sandbox.rootPath, { recursive: true, force: true });
        const restored = await service.ensureReadyForWorkspace(sandbox.workspaceId);
        expect(restored).toMatchObject({ id: sandbox.id, status: 'ready' });
        expect(git(sandbox.repos[0].path, 'rev-parse', 'HEAD')).toBe(head);
        expect(git(sandbox.repos[0].path, 'branch', '--show-current')).toBe(sandbox.branch);
    });

    it('refuses symlink escapes during restoration and execution without changing their target', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }] });
        const outside = path.join(tmp, 'outside');
        fs.mkdirSync(outside);
        fs.writeFileSync(path.join(outside, 'keep.txt'), 'untouched');
        const escaped = path.join(sandbox.rootPath, 'escape');
        fs.symlinkSync(outside, escaped, 'junction');
        await store.addProcess({ id: 'escape', type: 'chat', status: 'completed', startTime: new Date(), promptPreview: '',
            workingDirectory: escaped, metadata: { type: 'chat', workspaceId: sandbox.workspaceId } });
        await expect(service.ensureReadyForWorkspace(sandbox.workspaceId)).rejects.toThrow('outside this sandbox');
        fs.unlinkSync(escaped);
        await service.park(sandbox.id);
        fs.symlinkSync(outside, sandbox.rootPath, 'junction');
        await expect(service.ensureReadyForWorkspace(sandbox.workspaceId)).rejects.toThrow('symbolic link');
        expect(fs.readdirSync(outside)).toEqual(['keep.txt']);
        expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('untouched');
    });

    it('removes a sandbox, refusing while running or dirty unless forced', async () => {
        const sandbox = await createReady({ repos: [{ url: URL_APP }] });
        const clone = clonePath(path.join(dataDir, 'sandboxes'), URL_APP);

        await store.addProcess({ id: 'run', status: 'running', metadata: { workspaceId: sandbox.workspaceId } } as any);
        expect((await request(baseUrl, `/api/sandboxes/${sandbox.id}`, 'DELETE')).status).toBe(409);
        await store.updateProcess('run', { status: 'completed' } as any);

        fs.writeFileSync(path.join(sandbox.repos[0].path, 'wip.txt'), 'wip\n');
        const dirty = await request(baseUrl, `/api/sandboxes/${sandbox.id}`, 'DELETE');
        expect(dirty.status).toBe(409);
        expect(dirty.json().error).toContain('uncommitted');

        const removed = await request(baseUrl, `/api/sandboxes/${sandbox.id}?force=true`, 'DELETE');
        expect(removed.status).toBe(200);
        expect(removed.json().sandbox.status).toBe('removed');
        expect(fs.existsSync(sandbox.rootPath)).toBe(false);
        expect(git(clone, 'branch', '--list', sandbox.branch)).toBe('');
        expect(store.removeWorkspace).toHaveBeenCalledWith(sandbox.workspaceId);
        expect((await request(baseUrl, `/api/sandboxes/${sandbox.id}`)).status).toBe(404);
        expect((await request(baseUrl, '/api/sandboxes/capabilities')).json().activeSandboxes).toBe(0);
    });

    it('makes sandboxes in the configured location and removes them after it changes', async () => {
        location = path.join(tmp, 'custom');
        const sandbox = await createReady({ repos: [{ url: URL_APP }] });
        expect(sandbox.rootPath).toBe(path.join(tmp, 'custom', sandbox.id));
        expect(fs.existsSync(path.join(clonePath(path.join(tmp, 'custom'), URL_APP), 'HEAD'))).toBe(true);

        location = path.join(tmp, 'elsewhere');
        const removed = await request(baseUrl, `/api/sandboxes/${sandbox.id}`, 'DELETE');
        expect(removed.status).toBe(200);
        expect(fs.existsSync(sandbox.rootPath)).toBe(false);
        expect(git(clonePath(path.join(tmp, 'custom'), URL_APP), 'worktree', 'list', '--porcelain')).not.toContain(sandbox.id);
    });
});
