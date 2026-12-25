/**
 * Creating, changing and deleting projects and their context items must give
 * the same answers and the same files asked directly and through the Node
 * server, which passes the calls on, and the ones in the snapshots. Changes
 * made at the same time must all be kept. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { expectLogged } from './answer-log';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

type Body = Record<string, unknown>;
interface Side { front: RustFront; store: SqliteProcessStore }
interface ProjectJson extends Body { id: string; name: string; sortOrder?: number }

const AT = '2030-01-02T03:04:05.067Z';

describe.skipIf(why !== undefined)(`Rust front project changes${why ? ` [skipped: ${why}]` : ''}`, () => {
    /** Asked through its Node server, and directly. */
    let node: Side;
    let rust: Side;
    let dir: string;
    let log: unknown[];

    const start = async (): Promise<Side> => {
        const front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server' });
        return { front, store: new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') }) };
    };
    const call = async (side: Side, method: string, body: Body, query = side === node ? '?node' : '') => {
        const res = await fetch(`${side.front.url}/rpc/coc.v1.ProjectService/${method}${query}`, {
            method: 'POST', headers: { 'content-type': 'application/json', 'accept-encoding': 'identity' }, body: JSON.stringify(body),
        });
        return { status: res.status, type: res.headers.get('content-type'), json: await res.json() as Body };
    };
    /** Without this side's folder and the times of the change. */
    const plain = ({ front }: Side, text: string) => text.replaceAll(JSON.stringify(front.dataDir).slice(1, -1), '<data>').replaceAll(JSON.stringify(dir).slice(1, -1), '<dir>')
        .replace(/"machine":"[^"]*"/g, '"machine":"<machine>"').replace(/"20(?!30)\d\d-[^"]*Z"/g, '"<now>"');
    /** The project files and the registered projects. */
    const kept = async (side: Side) => {
        const { dataDir } = side.front;
        const files: Record<string, string> = {};
        for (const id of fs.readdirSync(path.join(dataDir, 'repos')).filter(name => name.startsWith('group-')).sort()) {
            files[id] = plain(side, fs.readFileSync(path.join(dataDir, 'repos', id, 'group.json'), 'utf8'));
        }
        const order = path.join(dataDir, 'project-order.json');
        const registered = (await side.store.getWorkspaces()).filter(w => w.id.startsWith('group-'));
        return { files, order: fs.existsSync(order) ? fs.readFileSync(order, 'utf8') : '', registered: JSON.parse(plain(side, JSON.stringify(registered))) };
    };
    /** Asks both servers, which must answer alike and leave the same files. */
    const same = async (method: string, body: Body, status = 200) => {
        const [fromNode, fromRust] = [await call(node, method, body), await call(rust, method, body)];
        const asked = `${method} ${JSON.stringify(body)}`;
        const shown = (side: Side, answer: typeof fromNode) => ({ ...answer, json: JSON.parse(plain(side, JSON.stringify(answer.json))) });
        expect(shown(rust, fromRust), asked).toEqual(shown(node, fromNode));
        expect(fromNode.status, asked).toBe(status);
        expect(await kept(rust), asked).toEqual(await kept(node));
        log.push([asked.slice(0, 200), shown(rust, fromRust)]);
        return fromNode.json;
    };
    const create = async (body: Body) => (await same('CreateProject', body)).project as ProjectJson;
    const update = async (id: string, project: Body, paths = Object.keys(project), status = 200) =>
        (await same('UpdateProject', { project: { id, ...project }, updateMask: paths.join(',') }, status)).project as ProjectJson;

    beforeAll(async () => {
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-project-changes-')));
        [node, rust] = await Promise.all([start(), start()]);
        for (const id of ['ws-a', 'ws-b', 'ws-c']) {
            fs.mkdirSync(path.join(dir, id));
            for (const { store } of [node, rust]) {await store.registerWorkspace({ id, name: id, rootPath: path.join(dir, id) });}
        }
    }, 180_000);
    afterAll(async () => {
        await Promise.all([node, rust].map(async side => { side?.store.close(); await side?.front.close(); }));
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    beforeEach(() => { log = []; });
    // Changes made at once leave the files in no set order, so a test that logs nothing has no snapshot.
    afterEach(async () => { if (log.length > 0) {expectLogged([...log, await kept(rust)]);} });

    it('creates projects', async () => {
        const full = await create({
            name: ' Full é ', repoIds: ['ws-a', 'ws-b'], icon: 'code', color: 'blue', runServerId: 'local',
            repos: [{ id: 'ws-b', description: 'The second', readOnly: true }, { id: 'ws-a', readOnly: false }],
        });
        expect(full).toMatchObject({ name: 'Full é', icon: 'code', runServerId: 'local' });
        expect((await create({ name: 'Full é' })).id).not.toBe(full.id);
        const bad: Body[] = [
            {}, { name: '  ' }, { name: 'x', icon: 'Not a key' }, { name: 'x', color: '#fff' }, { name: 'x', repoIds: ['none'] },
            { name: 'x', repos: [{ id: 'ws-a' }] }, { name: 'x', runServerId: 'elsewhere' }, { name: 'n'.repeat(500) },
        ];
        for (const body of bad) {await same('CreateProject', body, 400);}
    });

    it('changes every field', async () => {
        const { id } = await create({ name: 'Fields', repoIds: ['ws-a'] });
        await update(id, { name: 'Renamed' });
        await update(id, { repos: [{ id: 'ws-c', description: 'Third' }, { id: 'ws-a', readOnly: true, description: '' }] });
        await update(id, { icon: 'rocket', color: 'green', instructions: 'Be kind.\n', memberChatsInRepos: true, usageLimitAutoRetry: false, runServerId: 'local' });
        await update(id, { projectChatModel: { provider: 'claude', model: 'opus', effort: 'high', effortTier: 'max' }, threadModel: { auto: true, provider: 'x' } });
        await update(id, { threadModel: { model: 'no provider' } });
        await update(id, { sandboxSetup: { 'ws-a': { command: 'npm ci', copy: ['.env'] } } });
        await update(id, { sandboxSetup: { 'ws-a': {}, 'ws-c': { copy: ['a', 'b'] } } });
        await update(id, { notifications: { needsInput: false, threads: true } });
        await update(id, { notifications: {} });
        await update(id, { adoptedAt: AT });
        await update(id, { threadMarks: { 't-1': { resolved: true } } });
        await update(id, { threadMarks: { 't-2': { remindAt: AT } }, pinnedThreads: { 't-1': { pinnedAt: AT }, 't-9': {} } });
        await update(id, { pinnedThreads: { 't-1': {} } });
        await update(id, { archivedAt: AT });
        await update(id, {}, ['archivedAt', 'icon', 'color', 'instructions', 'runServerId', 'memberChatsInRepos', 'usageLimitAutoRetry', 'projectChatModel', 'savedEnvironmentId']);
    });

    it('orders projects', async () => {
        const ids: string[] = [];
        for (const name of ['One', 'Two', 'Three']) {ids.push((await create({ name })).id);}
        expect((await update(ids[2], { sortOrder: 0 })).sortOrder ?? 0).toBe(0);
        await update(ids[0], { sortOrder: 99 });
        expect((await update(ids[1], { pinned: true })).sortOrder ?? 0).toBe(0);
        await update(ids[1], { pinned: true });
        await update(ids[0], { pinned: true, sortOrder: 1 });
        await update(ids[1], { pinned: false });
        await update(ids[1], { sortOrder: -1, name: 'Not saved' }, undefined, 400);
    });

    it('refuses bad changes', async () => {
        const { id } = await create({ name: 'Bad' });
        await same('UpdateProject', {}, 400);
        await same('UpdateProject', { project: { id } }, 400);
        const bad: Body[] = [
            { name: '' }, { icon: 'Not a key' }, { repos: [{ id: 'none' }] }, { runServerId: 'elsewhere' },
            { savedEnvironmentId: 'env_0123456789ab' }, { savedEnvironmentId: 'odd' }, { instructions: 'x'.repeat(200_000) },
        ];
        for (const project of bad) {await update(id, project, undefined, 400);}
        for (const missing of ['group-none', 'ws-a', '../group-x']) {await update(missing, { name: 'x' }, undefined, 404);}
    });

    it('changes what a project works on', async () => {
        const { id: projectId } = await create({ name: 'Context', repoIds: ['ws-a'] });
        fs.writeFileSync(path.join(dir, 'ws-a', 'README.md'), 'hi');
        for (const { store } of [node, rust]) {await store.updateWorkspace('ws-c', { remoteUrl: 'https://github.com/acme/own.git' });}
        const add = (repos: Body[], status = 200) => same('CreateContextItems', { projectId, repos }, status);
        const { items } = await add([
            { url: ' https://github.com/acme/app.git ', branch: 'main', readOnly: true, note: ' The app ' },
            { url: 'https://github.com/ACME/app' }, { url: 'git@github.com:acme/own.git', note: 'Mine', branch: 'dev' },
            { url: 'https://dev.azure.com/org/project/_git/repo' }, { url: 'https://git.example.com/x/y.git' },
        ]) as { items: Body[] };
        expect(items.map(item => item.id)).toEqual(['ws-a', 'ws-c', 'repo:github.com/acme/app', expect.stringMatching(/^repo:/), expect.stringMatching(/^repo:/)]);
        const bad: Body[][] = [
            [], Array.from({ length: 51 }, () => ({ url: 'https://github.com/acme/app' })), [{}], [{ url: 'not a url' }],
            [{ url: 'https://github.com/acme/new' }, { url: 'https://github.com/acme/app', branch: '--upload-pack=x' }], [{ url: 'https://github.com/acme/new', note: 'n'.repeat(100_000) }],
        ];
        for (const repos of bad) {await add(repos, 400);}

        const set = (item: Body, paths = Object.keys(item).filter(key => key !== 'id'), status = 200) =>
            same('UpdateContextItem', { projectId, item, updateMask: paths.join(',') }, status);
        for (const id of ['ws-c', 'repo:github.com/acme/app']) {
            await set({ id, branch: 'feature/x', readOnly: true, note: 'New note' });
            await set({ id }, ['branch', 'readOnly', 'note']);
        }
        await set({ id: 'ws-a', pinnedFiles: ['README.md'], note: 'Pinned' });
        await set({ id: 'ws-a', pinnedFiles: [] });
        await set({ id: 'repo:github.com/acme/app', pinnedFiles: ['docs/a.md'] });
        // The note is kept when the pins after it are refused.
        await set({ id: 'ws-a', note: 'Kept', pinnedFiles: ['none.md'] }, undefined, 400);
        await set({ id: 'ws-a', pinnedFiles: ['../ws-b/x'] }, undefined, 400);
        await set({ id: 'ws-a', branch: 'main' }, undefined, 400);
        await set({ id: 'ws-a', branch: '-x' }, undefined, 400);
        await set({ id: 'none', note: 'x' }, undefined, 404);
        await set({ id: 'none', pinnedFiles: [] }, undefined, 404);
        await set({ note: 'x' }, undefined, 400);
        await set({ id: 'ws-a' }, [], 400);
        await set({ id: 'ws-a', name: 'x', url: 'y' }, undefined, 400);
        await set({ id: 'ws-a', checkout: 'CHECKOUT_STATE_OWN' }, undefined, 400);
        await set({ id: 'ws-a', checkout: 'CHECKOUT_STATE_CLONING', note: 'x' }, undefined, 400);
        for (const id of ['ws-a', 'repo:none']) {await set({ id, checkout: 'CHECKOUT_STATE_CLONING' });}
        await same('UpdateContextItem', { projectId, updateMask: 'note' }, 400);

        for (const itemId of ['ws-c', 'repo:github.com/acme/app', 'ws-a']) {await same('DeleteContextItem', { projectId, itemId });}
        for (const itemId of ['ws-c', '']) {await same('DeleteContextItem', { projectId, itemId }, 404);}
        for (const missing of ['', 'group-none', 'ws-a']) {
            await same('CreateContextItems', { projectId: missing }, 404);
            await same('UpdateContextItem', { projectId: missing, item: { id: 'x' }, updateMask: 'note' }, 404);
            await same('UpdateContextItem', { projectId: missing, item: { id: 'x', checkout: 'CHECKOUT_STATE_CLONING' }, updateMask: 'checkout' }, 404);
            await same('DeleteContextItem', { projectId: missing, itemId: 'x' }, 404);
        }
    });

    it('pauses and resumes', async () => {
        const { id } = await create({ name: 'Paused' });
        expect((await update(id, { pausedAt: AT })).pausedAt).toBeTruthy();
        expect((await update(id, {}, ['pausedAt'])).pausedAt).toBeUndefined();
    });

    it('deletes projects', async () => {
        const { id } = await create({ name: 'Short' });
        await same('DeleteProject', { id });
        for (const gone of [id, '', 'ws-a', 'group-none']) {await same('DeleteProject', { id: gone }, 404);}
        await same('GetProject', { id }, 404);
        expect((await create({ name: 'Short' })).id).not.toBe(id);
    });

    it('names the projects that already write a repo', async () => {
        for (const side of [node, rust]) {
            const res = await fetch(`${side.front.url}/rpc/coc.v1.SettingService/UpdateSettings`, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scope: { kind: 'SETTING_SCOPE_KIND_SERVER' }, values: { 'features.repoGroupExclusiveWriter': true } }),
            });
            expect(res.status, await res.clone().text()).toBe(200);
        }
        await create({ name: 'Writer', repoIds: ['ws-b'], repos: [{ id: 'ws-b', readOnly: false }] });
        const refused = await same('CreateProject', { name: 'Late', repoIds: ['ws-b'], repos: [{ id: 'ws-b', readOnly: false }] }, 400);
        expect(refused.details).toBeTruthy();
    });

    it('keeps every change made at once', async () => {
        const { id } = (await call(rust, 'CreateProject', { name: 'Busy' })).json.project as ProjectJson;
        const marks = Array.from({ length: 60 }, (_, n) => `t-${n}`);
        const answers = await Promise.all(marks.map((thread, n) => call(rust, 'UpdateProject', {
            project: { id, threadMarks: { [thread]: { resolved: true } } }, updateMask: 'threadMarks',
        }, n % 2 ? '?node' : '')));
        expect(answers.map(answer => answer.status)).toEqual(marks.map(() => 200));
        const { json } = await call(rust, 'GetProject', { id });
        expect(Object.keys((json.project as Body).threadMarks as object).sort()).toEqual([...marks].sort());
    });
});
