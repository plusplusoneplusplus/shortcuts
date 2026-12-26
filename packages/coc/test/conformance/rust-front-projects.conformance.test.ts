/**
 * ProjectService's reads (`GetProject`, `ListRepos`, `ListContextItems`) must
 * be the same asked directly and through the Node server, which passes them on,
 * and as in the snapshots.
 * Repos and projects are registered in the database and folders both read.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createClient, type Client } from '@connectrpc/connect';
import { createConnectTransport } from '@connectrpc/connect-node';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fromJson } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import { CheckoutState, ProjectService, SettingScopeKind, SettingService } from '@plusplusoneplusplus/coc-api';
import { GLOBAL_WORKSPACE_ID, PullRequestChatBindingStore, createRepoGroup, mutateRepoGroup, projectFilesRoot, writeSavedProjectOrder, type RepoGroupFile } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore, type AIProcess, type WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { CanvasStore } from '../../src/server/canvas/canvas-store';
import { expectLogged } from './answer-log';
import { sameServiceAnswer } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

type Loose = Record<string, unknown>;
interface Repos { repos?: (Loose & { id?: string; name?: string; taskCount?: number })[] }
interface Items { items?: (Loose & { id: string; kind: string; checkout: string })[] }

const T0 = '2026-01-02T03:04:05.067Z';

describe.skipIf(why !== undefined)(`Rust front projects${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let store: SqliteProcessStore;
    let client: Client<typeof ProjectService>;
    let dir: string;
    let log: unknown[];
    /** Every field set; nothing set; pinned and archived. */
    let full: string;
    let plain: string;
    let pinned: string;

    /** Asks both ways, and logs the answer without this machine's names and the times of the run. */
    const same = async <T>(method: string, request: object, except?: string): Promise<T> => {
        const answer = await sameServiceAnswer<T>(front.url, ProjectService, method, request, true, except);
        let text = JSON.stringify([`${method} ${JSON.stringify(request).slice(0, 200)}`, answer]).replaceAll(JSON.stringify(os.hostname()), '"<machine>"');
        // Twice inside the request's own text.
        for (const [folder, as] of [[front.dataDir, '<data>'], [dir, '<dir>']]) {
            const once = JSON.stringify(folder).slice(1, -1);
            text = text.replaceAll(JSON.stringify(once).slice(1, -1), as).replaceAll(once, as);
        }
        // How curl says why it can't connect differs by version.
        text = text.replace(/(Failed to connect to) .*? connect to server/g, '$1 <server>');
        log.push(JSON.parse(text.replace(/"20(?!25-|26-0[12]-)\d\d-[^"]*Z"/g, '"<now>"')));
        return answer;
    };
    const project = async (id: string) => (await same<{ project: Loose }>('getProject', { id })).project;
    const list = (request: object) => same<Repos>('listRepos', request);
    const context = (projectId: string) => same<Items>('listContextItems', { projectId });

    async function repo(id: string, over: Partial<WorkspaceInfo> = {}, git = false): Promise<string> {
        const rootPath = path.join(dir, id);
        fs.mkdirSync(git ? path.join(rootPath, '.git') : rootPath, { recursive: true });
        await store.registerWorkspace({ id, name: id, rootPath, ...over });
        return id;
    }
    const group = async (name: string, members: string[], file: Partial<RepoGroupFile> = {}) => {
        const { id } = await createRepoGroup(front.dataDir, store, { name, members });
        await mutateRepoGroup(front.dataDir, id, current => ({ ...current, ...file }));
        return id;
    };

    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server' });
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        client = createClient(ProjectService, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-projects-')));

        await repo('ws-github', { name: 'Zulu', remoteUrl: 'https://github.com/owner/repo.git', color: '#0078d4', description: 'A repo' }, true);
        await repo('ws-ado', { name: 'éclair', remoteUrl: 'https://org@dev.azure.com/org/MyProject/_git/repo' }, true);
        await repo('ws-folder', { name: 'alpha-2' });
        await repo('ws-unnamed', { name: '' });
        await repo('ws-gone', { name: 'Alpha 10' });
        await repo('ws-removed');

        full = await group('Full', ['ws-github', 'ws-ado', 'ws-folder', 'ws-gone', 'ws-removed'], {
            icon: 'code', color: 'blue', pinnedAt: T0, adoptedAt: T0, instructions: 'Be kind.\n', orchestratorProcessId: 'chat-1',
            descriptions: { 'ws-github': 'The main one', 'ws-gone': 'wörld' }, readOnlyMembers: ['ws-folder', 'ws-removed'],
            runOn: { serverId: 'local' }, environmentId: 'env_0123456789ab', usageLimitAutoRetry: false, memberChatsInRepos: true,
            threadMarks: { 't-1': { resolved: true, at: T0 }, 't-2': { resolved: false, at: T0, remindAt: '2026-02-01T00:00:00.000Z' }, 7: { resolved: true, at: T0 } },
            pinnedThreads: { 't-1': T0, 't-3': '2026-01-05T00:00:00.000Z' },
            sandboxSetup: { 'ws-github': { command: 'npm ci', copy: ['.env', 'a/*.json'] }, 'ws-ado': { command: 'make' } },
            pinnedFiles: ['plan.md', 'notes/a b.md'], pausedAt: T0, pausedChats: ['chat-1', 't-2'],
            notifications: { needsInput: false, threads: true },
            models: { orchestrator: { provider: 'claude', model: 'opus', reasoningEffort: 'high', effortTier: 'max' }, threads: { autoProviderRouting: true } },
            remoteRepos: [
                { url: 'https://github.com/owner/other', branch: 'dev', readOnly: true, note: 'Later' },
                { url: 'https://127.0.0.1:1/some/repo.git' },
                { url: 'https://github.com/owner/repo.git', workspaceId: 'ws-github', branch: 'main' },
            ],
            repoPins: { 'github.com/owner/repo': ['docs/plan.md'], 'ws:ws-folder': ['a.txt', 'b.txt'] },
        });
        plain = await group('plain', []);
        pinned = await group('Éclair', ['ws-github'], { pinnedAt: T0, archivedAt: T0, icon: 'rocket' });
        fs.rmSync(path.join(dir, 'ws-gone'), { recursive: true });
        await store.removeWorkspace('ws-removed');
    }, 180_000);
    afterAll(async () => {
        store?.close();
        await front?.close();
        if (dir) {fs.rmSync(dir, { recursive: true, force: true });}
    });

    beforeEach(() => { log = []; });
    afterEach(() => expectLogged(log));

    it('reads the same project', async () => {
        const read = await project(full);
        expect(read).toMatchObject({ name: 'Full', pinned: true, runServerId: 'local', pausedChatIds: ['chat-1', 't-2'], threadModel: { auto: true } });
        expect((read.repos as Loose[]).map(r => r.missingReason ?? '')).toEqual(['', '', '', 'path-missing', 'workspace-removed']);
        expect(Object.keys(read.threadMarks as object).sort()).toEqual(['7', 't-1', 't-2']);
        await project(plain);
        await project(pinned);
        for (const id of ['', 'none', 'group-none', 'ws-github', '../group-x']) {await same('getProject', { id });}
    });

    it('sees a change at once, with the time of it', async () => {
        const file = path.join(front.dataDir, 'repos', plain, 'group.json');
        for (let n = 0; n < 40; n++) {
            const seconds = 1_760_000_000 + n * 977 + (n * 7919 % 100_000) / 100_000;
            fs.utimesSync(file, seconds, seconds);
            await project(plain);
        }
        await client.updateProject({ project: { id: plain, instructions: 'New', color: 'green' }, updateMask: { paths: ['instructions', 'color'] } });
        expect(await project(plain)).toMatchObject({ instructions: 'New', color: 'green' });
    });

    it('sorts projects the same, saved order or not', async () => {
        const names = ['Zeta', 'zeta', 'alpha', 'Álpha', 'ALPHA', 'item 10', 'item 2', 'item-1', '_x', '日本', 'ß', 'ss', 'Straße', 'strasse', 'ﬁn', 'fin', 'O’Neil', "O'Neil", 'a b', 'ab', 'a-b', 'aB c', '“q”', '"q"', 'Ørsted', 'orsted', 'Ægir', 'aegir', '🚀 go', 'go'];
        const ids: string[] = [];
        for (const [n, name] of names.entries()) {ids.push(await group(name, [], n % 5 === 0 ? { pinnedAt: T0 } : {}));}
        const places = async () => Object.fromEntries(((await list({ all: true, ids })).repos ?? []).map(r => [r.id, r.projectSortOrder ?? 0]));
        const byName = await places();
        expect(new Set(Object.values(byName)).size).toBe(ids.length);
        for (const id of ids) {expect((await project(id)).sortOrder ?? 0).toBe(byName[id]);}
        writeSavedProjectOrder(front.dataDir, [ids[7], 'group-none', ids[3], full, ids[12], ids[3]]);
        expect(await places()).not.toEqual(byName);
        await project(full);
    });

    it('lists the same repos', async () => {
        const { repos } = await list({});
        expect(repos?.map(r => r.name)).toEqual(expect.arrayContaining(['alpha-2', 'Alpha 10', 'éclair', 'ws-unnamed', 'Zulu']));
        expect(repos?.some(r => r.id === GLOBAL_WORKSPACE_ID || r.id === full)).toBe(false);
        const all = (await list({ all: true })).repos ?? [];
        expect(all.find(r => r.id === full)).toMatchObject({ projectIcon: 'code', projectPinned: true });
        expect(all.find(r => r.id === 'ws-github')).toMatchObject({ isGitRepo: true, color: '#0078d4' });
        const ids = ['ws-folder', full, 'none', 'ws-github', 'ws-folder'];
        expect((await list({ ids })).repos?.map(r => r.id)).toEqual(['ws-folder', full, 'ws-github', 'ws-folder']);
        await list({ ids, all: true });
        await list({ ids: ['none'] });
    });

    it('marks the same repo as inside WSL', async () => {
        await store.registerWorkspace({ id: 'ws-wsl', name: 'In WSL', rootPath: '\\\\wsl$\\Ubuntu\\home\\u\\repo' });
        expect((await list({ ids: ['ws-wsl'], all: true })).repos).toEqual([expect.objectContaining({ wsl: { distro: 'Ubuntu' } })]);
        await store.removeWorkspace('ws-wsl');
    });

    it('counts the same plans', async () => {
        const tasks = path.join(front.dataDir, 'repos', 'ws-github', 'tasks');
        const files = ['one.md', 'two.plan.md', 'two.spec.md', 'feature/three.md', 'feature/deep/four.md', 'archive/old.md', 'feature/archive/older.md', 'notes.txt', 'CONTEXT.md'];
        for (const file of files) {
            fs.mkdirSync(path.dirname(path.join(tasks, file)), { recursive: true });
            fs.writeFileSync(path.join(tasks, file), '---\nstatus: pending\n---\n# Plan\n');
        }
        const { repos } = await list({ all: true, tasks: true });
        expect(repos?.find(r => r.id === 'ws-github')?.taskCount).toBeGreaterThan(3);
        await list({ tasks: true });
    });

    it('finds the same repos in a folder', async () => {
        const found = path.join(dir, 'many');
        for (const name of ['b', 'a', 'not-git']) {fs.mkdirSync(path.join(found, name, name === 'not-git' ? 'src' : '.git'), { recursive: true });}
        expect((await list({ discoverPath: found })).repos).toHaveLength(2);
        expect(await list({ discoverPath: path.join(dir, 'ws-github') })).toEqual({});
        await list({ discoverPath: dir });
        for (const discoverPath of [' ', path.join(dir, 'none'), path.join(front.dataDir, 'repos', full, 'group.json')]) {await list({ discoverPath });}
    });

    it('counts the same badges', async () => {
        for (const [id, status] of [['p-1', 'completed'], ['p-2', 'failed'], ['p-3', 'running'], ['p-4', 'completed']]) {
            await store.addProcess({ id, type: 'chat', promptPreview: id, fullPrompt: id, status, startTime: new Date(T0), ...(status === 'running' ? {} : { endTime: new Date(T0) }), metadata: { type: 'chat', workspaceId: 'ws-github' } } as unknown as AIProcess);
        }
        store.markManySeen([{ processId: 'p-4', seenAt: T0 }]);
        const session = (repoId: string, id: string, record: string) => {
            const folder = path.join(front.dataDir, 'repos', repoId, 'ralph-sessions', id);
            fs.mkdirSync(folder, { recursive: true });
            fs.writeFileSync(path.join(folder, 'session.json'), record);
        };
        for (const repoId of ['ws-folder', full]) {
            session(repoId, 'waits', '{"phase":"awaiting-input"}');
            session(repoId, 'runs', '{"phase":"executing"}');
            session(repoId, 'damaged', '{');
        }
        const { repos } = await list({ ids: ['ws-github', 'ws-folder', full, 'none', 'ws-ado'], badges: true });
        const counts = Object.fromEntries((repos ?? []).map(r => [r.id, [r.unreadCount ?? 0, r.ralphAwaitingInput ?? 0]]));
        expect(counts).toEqual({ 'ws-github': [2, 0], 'ws-folder': [0, 1], [full]: [0, 1], 'ws-ado': [0, 0] });
        await list({ all: true, badges: true, tasks: true });
        const ids = (count: number) => Array.from({ length: count }, (_, n) => `none-${n}`);
        await list({ ids: ids(500), badges: true });
        await list({ ids: ids(501), badges: true });
    });

    it('says the same about who writes each repo', async () => {
        const requests = [
            { access: true }, { access: true, accessProjectId: full }, { access: true, accessProjectId: ` ${pinned} `, ids: ['ws-ado'] }, { access: true, all: true, badges: true },
            { access: true, accessProjectId: 'group-none' }, { access: true, accessProjectId: 'none' }, { accessProjectId: 'group-none' },
        ];
        for (const request of requests) {expect(await list(request)).not.toHaveProperty('exclusiveWriter');}
        const settings = createClient(SettingService, createConnectTransport({ baseUrl: `${front.url}/rpc`, httpVersion: '1.1' }));
        const exclusive = (on: boolean) => settings.updateSettings({ scope: { kind: SettingScopeKind.SERVER }, values: { 'features.repoGroupExclusiveWriter': fromJson(ValueSchema, on) } });
        await exclusive(true);
        for (const request of requests) {await list(request);}
        const { repos } = await list(requests[1]);
        const writers = (id: string) => (repos?.find(r => r.id === id)?.access as { shared?: boolean; writers?: Loose[] } | undefined);
        expect(writers('ws-github')).toMatchObject({ shared: true });
        expect(writers('ws-github')?.writers?.length).toBeGreaterThan(0);
        expect(repos?.at(-1)).toMatchObject({ id: 'ws-removed', name: 'ws-removed', access: { unresolved: true } });
        await exclusive(false);
    });

    it('shows the same git status', async () => {
        const root = path.join(dir, await repo('ws-status', { remoteUrl: 'https://github.com/owner/status.git' }));
        execFileSync('git', ['init', '-q', '-b', 'topic', root]);
        fs.writeFileSync(path.join(root, 'new.txt'), 'new\n');
        const { repos } = await list({ git: true });
        expect(repos?.find(r => r.id === 'ws-status')?.git).toMatchObject({ isGitRepo: true, branch: 'topic', dirty: true, remoteUrl: 'https://github.com/owner/status.git' });
        expect(repos?.find(r => r.id === 'ws-folder')).toHaveProperty('git', {});
        // Not kept in the Rust server: it shows what a refresh reads now.
        execFileSync('git', ['-C', root, 'symbolic-ref', 'HEAD', 'refs/heads/other']);
        expect((await list({ git: true, refresh: true, ids: ['ws-status'] })).repos?.[0].git).toMatchObject({ branch: 'other' });
        await list({ git: true, all: true, badges: true, access: true, accessProjectId: full });
        await list({ git: true, ids: ['none'] });
        await list({ git: true, discoverPath: dir });
        await store.removeWorkspace('ws-status');
    });

    it('counts the same usage', async () => {
        const chat = async (id: string, workspaceId: string, total: number, over: Record<string, unknown> = {}, model?: string) => {
            await store.addProcess({
                id, type: 'chat', promptPreview: `chat ${id}`, fullPrompt: id, status: 'completed', startTime: new Date(T0), endTime: new Date(T0),
                metadata: { type: 'chat', workspaceId, ...(model ? { model, provider: 'claude' } : {}) },
                ...(total ? { cumulativeTokenUsage: { inputTokens: total - 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: total, turnCount: 1 } } : {}), ...over,
            } as unknown as AIProcess);
        };
        await chat('chat-1', full, 100, { title: 'The project chat' }, 'claude-opus-4-5');
        await chat('queue_u-2', full, 5000, { customTitle: '  Named ' }, 'claude-sonnet-4-5');
        await chat('u-3', full, 700, { startTime: new Date(), endTime: new Date() });
        await chat('u-idle', full, 0);
        await chat('u-other', 'ws-ado', 9000, {}, 'unknown-model');
        const bindings = new PullRequestChatBindingStore(store.getDatabase());
        bindings.bind('origin-x', '12', 'u-2');
        bindings.bind('origin-y', '13', 'u-2');
        new CanvasStore(front.dataDir).createCanvas({ workspaceId: full, type: 'markdown', title: 'Plan', content: '# Plan', processId: 'queue_u-2' });
        const files = projectFilesRoot(front.dataDir, full);
        fs.mkdirSync(path.join(files, 'deep'), { recursive: true });
        fs.writeFileSync(path.join(files, 'deep', 'a.txt'), 'hello');

        const usage = (request: object) => same<Loose>('getProjectUsage', request, 'generatedAt');
        const all = await usage({ projectId: full });
        expect((all.threads as Loose[]).map(t => [t.chatId, t.title, t.projectChat ?? false, t.pullRequests ?? 0, t.artifacts ?? 0])).toEqual([
            ['queue_u-2', 'Named', false, 2, 1], ['u-3', 'chat u-3', false, 0, 0], ['chat-1', 'The project chat', true, 0, 0],
        ]);
        expect(all).toMatchObject({ threadCount: 2, fileCount: 1, fileBytes: '5' });
        expect((await usage({ projectId: full, days: 1 })).threads).toHaveLength(1);
        await usage({ projectId: plain });
        expect((await usage({ chatIds: ['u-other', 'chat-1', 'none'], days: 0 })).threads).toHaveLength(2);
        for (const request of [{}, { projectId: full, days: -1 }, { projectId: 'none' }, { projectId: 'group-none' }, { chatIds: Array.from({ length: 501 }, (_, n) => `${n}`) }]) {
            await same('getProjectUsage', request);
        }
    });

    it('lists the same context, clones that run or failed too', async () => {
        const items = (await context(full)).items ?? [];
        expect(items.map(i => i.kind.replace('CONTEXT_KIND_', ''))).toEqual(['GITHUB', 'ADO', 'FOLDER', 'FOLDER', 'FOLDER', 'GITHUB', 'GIT']);
        expect(items[2]).toMatchObject({ machine: os.hostname(), pinnedFiles: ['a.txt', 'b.txt'] });
        expect(await context(plain)).toEqual({});
        for (const projectId of ['', 'none', 'group-none']) {await same('listContextItems', { projectId });}

        // Nothing listens there, so the clone fails.
        const { id } = items[6];
        await client.updateContextItem({ projectId: full, item: { id, checkout: CheckoutState.CLONING }, updateMask: { paths: ['checkout'] } });
        await expect.poll(async () => (await client.listContextItems({ projectId: full })).items.find(i => i.id === id)?.checkout, { timeout: 30_000 }).toBe(CheckoutState.FAILED);
        const failed = (await context(full)).items?.find(i => i.id === id);
        expect(failed).toMatchObject({ checkout: 'CHECKOUT_STATE_FAILED', checkoutError: expect.any(String) });
    }, 60_000);
});
