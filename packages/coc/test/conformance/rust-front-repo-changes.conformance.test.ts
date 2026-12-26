/**
 * Registering, changing and forgetting repos must give the same answers and
 * keep the same rows asked directly and through the Node server, which passes
 * the calls on, and the ones in the snapshots. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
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
interface RepoJson extends Body { id: string; name: string; rootPath: string }

describe.skipIf(why !== undefined)(`Rust front repo changes${why ? ` [skipped: ${why}]` : ''}`, () => {
    /** Asked through its Node server, and directly. */
    let node: Side;
    let rust: Side;
    let dir: string;
    let log: unknown[];

    const start = async (): Promise<Side> => {
        const front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server' });
        return { front, store: new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') }) };
    };
    const call = async (side: Side, method: string, body: Body) => {
        const res = await fetch(`${side.front.url}/rpc/coc.v1.ProjectService/${method}${side === node ? '?node' : ''}`, {
            method: 'POST', headers: { 'content-type': 'application/json', 'accept-encoding': 'identity' }, body: JSON.stringify(body),
        });
        return { status: res.status, type: res.headers.get('content-type'), json: await res.json() as Body };
    };
    /** Without this machine's folder, and the ids made from it. */
    const plain = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(JSON.stringify(dir).slice(1, -1), '<dir>').replace(/ws-v2-[0-9a-z]+/g, '<id>'));
    /** The registered repos, without each server's own workspaces inside its data directory. */
    const kept = async ({ front, store }: Side) =>
        (await store.getWorkspaces()).filter(w => !w.rootPath?.startsWith(front.dataDir)).sort((a, b) => a.id < b.id ? -1 : 1);
    /** Asks both servers, which must answer alike and keep the same repos. */
    const same = async (method: string, body: Body, status = 200) => {
        const [fromNode, fromRust] = [await call(node, method, body), await call(rust, method, body)];
        const asked = `${method} ${JSON.stringify(body)}`;
        expect(fromRust, asked).toEqual(fromNode);
        expect(fromNode.status, asked).toBe(status);
        expect(await kept(rust), asked).toEqual(await kept(node));
        log.push(plain([asked, fromRust]));
        return fromNode.json;
    };
    const create = async (body: Body) => (await same('CreateRepo', body)).repo as RepoJson;
    const update = async (id: string, repo: Body, status = 200) =>
        (await same('UpdateRepo', { repo: { id, ...repo }, updateMask: Object.keys(repo).join(',') }, status)).repo as RepoJson;
    const folder = (name: string, remotes: Record<string, string> = {}) => {
        const root = path.join(dir, name);
        fs.mkdirSync(root);
        if (Object.keys(remotes).length) {execFileSync('git', ['init', '-q'], { cwd: root });}
        for (const [remote, url] of Object.entries(remotes)) {execFileSync('git', ['remote', 'add', remote, url], { cwd: root });}
        return root;
    };

    beforeAll(async () => {
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-repo-changes-')));
        [node, rust] = await Promise.all([start(), start()]);
    }, 180_000);
    afterAll(async () => {
        await Promise.all([node, rust].map(async side => { side?.store.close(); await side?.front.close(); }));
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    beforeEach(() => { log = []; });
    afterEach(async () => expectLogged([...log, plain((await kept(rust)).map(repo => [repo.name, repo]).sort())]));

    it('registers folders', async () => {
        const root = folder('With é', { upstream: 'https://github.com/acme/up.git', origin: 'https://github.com/acme/app.git' });
        const repo = await create({ rootPath: ` ${root}${path.sep} ` });
        expect(repo).toMatchObject({ name: 'With é', rootPath: root, remoteUrl: 'https://github.com/acme/app.git', isGitRepo: true });
        // The same folder again keeps its registration.
        expect(await create({ rootPath: path.join(root, 'x', '..'), name: 'Other', color: 'red' })).toEqual(repo);
        expect(await create({ rootPath: folder('one', { fork: 'git@github.com:acme/fork.git' }), name: ' One ', color: '#123456' }))
            .toMatchObject({ name: 'One', color: '#123456', remoteUrl: 'git@github.com:acme/fork.git' });
        const plain = folder('plain');
        expect((await create({ rootPath: plain, remoteUrl: 'https://example.com/r.git' })).isGitRepo).toBeFalsy();
        // An id registers the folder under that id, also when it is known.
        expect((await create({ id: ' fixed ', rootPath: plain })).id).toBe('fixed');
        expect((await create({ id: 'fixed', rootPath: root, name: 'Moved' })).rootPath).toBe(root);
        expect((await create({ rootPath: path.join(dir, 'not there') })).missing).toBe(true);
        for (const rootPath of ['', '  ', 'relative/folder', './x']) {await same('CreateRepo', { rootPath }, 400);}
    });

    it('changes fields', async () => {
        const { id } = await create({ rootPath: folder('fields'), name: 'Fields' });
        expect(await update(id, { name: 'Renamed', description: 'About "it"\n', color: 'blue' })).toMatchObject({ name: 'Renamed', color: 'blue' });
        await update(id, { rootPath: folder('moved', { origin: 'https://github.com/acme/m.git' }), remoteUrl: 'https://github.com/acme/m.git' });
        await update(id, { name: '', color: '', description: '', remoteUrl: '' });
        await update(id, {});
        // Named in the mask but not sent.
        await same('UpdateRepo', { repo: { id, name: 'x' }, updateMask: 'description,name' });
        await same('UpdateRepo', { repo: { id, name: 'Not saved' }, updateMask: 'name,isGitRepo' }, 400);
        await same('UpdateRepo', {}, 400);
        await same('UpdateRepo', { repo: { name: 'x' }, updateMask: 'name' }, 400);
        await update('none', { name: 'x' }, 404);
    });

    it('forgets repos and keeps their folders', async () => {
        const root = folder('gone');
        const { id } = await create({ rootPath: root });
        await same('DeleteRepo', { id });
        expect(fs.existsSync(root)).toBe(true);
        await same('DeleteRepo', { id }, 404);
        await same('DeleteRepo', {}, 400);
        for (const kept of ['global', 'group-none']) {await same('DeleteRepo', { id: kept }, 404);}
        expect((await create({ rootPath: root })).id).toBe(id);
    });

    it('never forgets a project as a repo', async () => {
        for (const side of [node, rust]) {
            const { id } = (await call(side, 'CreateProject', { name: 'Kept' })).json.project as RepoJson;
            expect((await call(side, 'DeleteRepo', { id })).status).toBe(404);
            expect((await call(side, 'GetProject', { id })).status).toBe(200);
        }
    });
});
