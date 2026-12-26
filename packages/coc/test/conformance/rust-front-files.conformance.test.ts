/**
 * FileService's writes, searches, notes and project files must be the same whichever way a request
 * comes: straight to coc-server, or through its Node server (`?node`), as from a phone. Two fronts
 * get the same raw HTTP requests, each over its own copy of one repo. After each request the answers
 * must match byte for byte, and so must the files; a snapshot keeps the answers.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { create, toBinary } from '@bufbuild/protobuf';
import { CreateFileRequestSchema, ProjectService, RootKind, SearchFilesRequestSchema, createCocClient, createCocTransport, recordDocumentId } from '@plusplusoneplusplus/coc-api';
import { DocumentCollection } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { CanvasStore, type CreateCanvasInput } from '../../src/server/canvas/canvas-store';
import { loggedAnswer } from './answer-log';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

const REPO = 'ws-rust-front-file-writes';
const SANDBOX = 'sandbox-preview1';
const VIRTUAL = 'global-workspace-00';
const root = { kind: 'ROOT_KIND_REPO', id: REPO };
const json = { 'content-type': 'application/json' };
const proto = { 'content-type': 'application/proto' };

interface Answer { status: number; type?: string; body: Buffer }

/** The front that is asked through its Node server. */
let node: RustFront;

function post(baseUrl: string, method: string, headers: Record<string, string>, body: Buffer | string): Promise<Answer> {
    const url = new URL(`/rpc/coc.v1.FileService/${method}${baseUrl === node.url ? '?node' : ''}`, baseUrl);
    return new Promise((resolve, reject) => {
        const req = http.request(url, { method: 'POST', headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) } }, res => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, type: res.headers['content-type'], body: Buffer.concat(chunks) }));
        });
        req.setTimeout(20_000, () => req.destroy(new Error(`no answer within 20s from ${url.href}`)));
        req.on('error', reject);
        req.end(body);
    });
}

/** Every file under `dir` with its content; folders end in `/`. `.git` is left out. */
function tree(dir: string): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (at: string, rel: string) => {
        for (const entry of fs.readdirSync(at, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            if (entry.name === '.git') {continue;}
            const name = rel ? `${rel}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                out[`${name}/`] = '';
                walk(path.join(at, entry.name), name);
            } else {
                out[name] = fs.readFileSync(path.join(at, entry.name)).toString('base64');
            }
        }
    };
    walk(dir, '');
    return out;
}

function makeRepo(dir: string): void {
    const write = (file: string, content: string | Buffer) => {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), content);
    };
    write('.gitignore', 'ignored/\n');
    write('README.md', '# Title\nfoo bar FOO\n"quoted" é 😀 foo\n');
    write('src/a.ts', 'export const foo = 1;\nconst food = foo + 2;\n');
    write('src/deep/b.ts', 'foo\n'.repeat(30));
    write('ignored/x.txt', 'foo ignored\n');
    write('bin.dat', Buffer.from([0, 1, 2, 0, 255]));
    write('docs/notes.md', '# Notes\n');
    write('crlf.txt', 'one foo\r\ntwo foo\r\n');
    write('huge.txt', 'x'.repeat(1024 * 1024 + 1));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('config', 'core.autocrlf', 'false');
    git('add', 'README.md', 'src/a.ts');
    git('commit', '-q', '-m', 'first');
}

describe.skipIf(why !== undefined)(`Rust front FileService writes${why ? ` [skipped: ${why}]` : ''}`, () => {
    let rust: RustFront;
    let base: string;
    const repos: string[] = [];
    beforeAll(async () => {
        base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-file-writes-')));
        // A file manager that only writes down what it was asked to open, and any CoC switch it got.
        const bin = path.join(base, 'bin');
        fs.mkdirSync(bin);
        fs.writeFileSync(path.join(bin, 'xdg-open'), '#!/bin/sh\n{ echo "$1"; env | grep -E "^COC_(SERVICE|STORE|TURN)_OWNER_"; } > "$OPENED.part"\nmv "$OPENED.part" "$OPENED"\n', { mode: 0o755 });
        const opens = (side: number) => ({ PATH: `${bin}${path.delimiter}${process.env.PATH}`, OPENED: path.join(base, `opened-${side}`) });
        // A sandbox is there before the servers start, because Node keeps sandbox records in memory.
        const data = await Promise.all([0, 1].map(async side => {
            const dataDir = path.join(base, String(side), 'data');
            const box = path.join(base, String(side), 'box');
            fs.mkdirSync(dataDir, { recursive: true });
            fs.writeFileSync(path.join(dataDir, 'config.yaml'), 'terminal:\n  enabled: false\nskills:\n  autoUpdate: false\n  defaultSkills: []\nkusto:\n  enabled: true\n');
            fs.mkdirSync(path.join(box, 'one', 'src'), { recursive: true });
            fs.writeFileSync(path.join(box, 'one', 'src', 'in-box.ts'), 'boxed\n');
            const store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
            try {
                await store.registerWorkspace({ id: SANDBOX, name: 'box', rootPath: box, virtual: true });
                const record = { id: SANDBOX.slice('sandbox-'.length), name: 'box', workspaceId: SANDBOX, status: 'ready', rootPath: box, repos: [{ name: 'one', path: path.join(box, 'one') }] };
                new DocumentCollection<object>(store.getDatabase(), 'sandboxes').put('_server', record.id, record);
            } finally {store.close();}
            return dataDir;
        }));
        [node, rust] = await Promise.all([
            startRustFront('127.0.0.1', opens(0), false, data[0]),
            startRustFront('127.0.0.1', opens(1), false, data[1]),
        ]);
        for (const [index, front] of [node, rust].entries()) {
            const repo = path.join(base, String(index), 'repo');
            makeRepo(repo);
            repos.push(repo);
            const projects = createCocClient(ProjectService, createCocTransport({ baseUrl: front.url }));
            await projects.createRepo({ rootPath: repo, name: 'files', id: REPO });
        }
    }, 120_000);
    afterAll(async () => {
        await Promise.all([node?.close(), rust?.close()]);
        if (base) {fs.rmSync(base, { recursive: true, force: true });}
    });

    let log: string[] = [];
    const keep = (name: string, status: number, body: string) =>
        // A folder's size is the file system's (4096 on ext4, by entry count on APFS).
        log.push(loggedAnswer(name, status, body.replace(/(\\?"kind\\?":\\?"PREVIEW_KIND_DIRECTORY\\?"[^}]*\\?"size\\?":\\?")\d+/g, '$1FOLDER'),
            { [path.join(base, '1')]: 'BASE', [base]: 'BASE', [base.slice(1)]: 'BASE', [os.homedir()]: 'HOME' }));
    /** Whether the disk the test writes on ignores upper and lower case, as macOS's does. */
    const ignoresCase = () => fs.existsSync(base.toUpperCase()) && fs.existsSync(base.toLowerCase());
    /**
     * A path that differs from a file's only by case names that file on a disk
     * that ignores case, and nothing elsewhere: what the server answers is the
     * disk's, so it is checked here and kept out of the recording.
     */
    const caseOnly = (answers: Record<string, unknown>[]) => {
        for (const answer of answers) {expect(answer.code === undefined, JSON.stringify(answer)).toBe(ignoresCase());}
    };
    beforeEach(() => { log = []; });
    afterEach(() => { expect(log).toMatchSnapshot(); });

    /** One request to both fronts, in turn so the trees can be compared after it; answers Rust's. */
    const compare = async (method: string, request: object | Buffer, headers: Record<string, string> = json, kept = true): Promise<Answer> => {
        const body = Buffer.isBuffer(request) ? request : JSON.stringify(request);
        const name = `${method} ${Buffer.isBuffer(request) ? '(proto)' : body}`;
        const fromNode = await post(node.url, method, headers, body);
        const fromRust = await post(rust.url, method, headers, body);
        const shown = (a: Answer) => ({ name, status: a.status, type: a.type, body: a.body.toString(headers === proto && a.status === 200 ? 'base64' : 'utf8') });
        expect(shown(fromRust)).toEqual(shown(fromNode));
        if (kept) {keep(name, fromRust.status, shown(fromRust).body);}
        expect(tree(repos[1]), `files after ${name}`).toEqual(tree(repos[0]));
        return fromRust;
    };
    const answer = (a: Answer) => JSON.parse(a.body.toString()) as Record<string, unknown>;

    it('refuses stale repo-file saves and chains revisions across accepted saves', async () => {
        const target = { root, path: 'revision.txt' };
        const created = answer(await compare('CreateFile', { ...target, content: 'one' })) as { file: { revision: string } };
        const first = created.file.revision;
        const read = answer(await compare('GetFile', target)) as { file: { revision: string } };
        expect(read.file.revision).toBe(first);
        expect(first).toMatch(/^[a-f0-9]{64}$/);
        for (const repo of repos) fs.writeFileSync(path.join(repo, target.path), 'newer');
        for (const baseRevision of [first, 'stale']) {
            const refused = await compare('UpdateFile', { ...target, content: 'mine', baseRevision, updateMask: 'content' });
            expect(refused.status).toBe(409);
            expect(answer(refused)).toMatchObject({ code: 'aborted' });
            for (const repo of repos) expect(fs.readFileSync(path.join(repo, target.path), 'utf8')).toBe('newer');
        }
        let revision = (answer(await compare('GetFile', target)) as { file: { revision: string } }).file.revision;
        for (const content of ['two', 'three']) {
            const saved = answer(await compare('UpdateFile', { ...target, content, baseRevision: revision, updateMask: 'content' })) as { file: { revision: string } };
            expect(saved.file.revision).not.toBe(revision);
            revision = saved.file.revision;
            expect((answer(await compare('GetFile', target)) as { file: { revision: string } }).file.revision).toBe(revision);
        }
        for (const repo of repos) fs.unlinkSync(path.join(repo, target.path));
        const missing = await compare('UpdateFile', { ...target, content: 'mine', baseRevision: revision, updateMask: 'content' });
        expect(answer(missing)).toMatchObject({ code: 'aborted' });
        for (const repo of repos) expect(fs.existsSync(path.join(repo, target.path))).toBe(false);
        await compare('UpdateFile', { ...target, content: 'forced', baseRevision: '', updateMask: 'content' });
        for (const repo of repos) expect(fs.readFileSync(path.join(repo, target.path), 'utf8')).toBe('forced');
    }, 120_000);

    it('creates, writes and deletes repo files the same either way', async () => {
        // Warm the file index first: a write must still show in a name search at once.
        await compare('SearchFiles', { root, query: 'fresh' });
        for (const req of [
            { root, path: 'fresh.md', content: '# Fresh\n' },
            { root, path: '/new/dir/é 😀.txt/', content: 'é\n' },
            { root, path: 'empty.txt' },
            { root, path: 'README.md', content: 'x' },
            { root, path: 'src', content: 'x' },
            { root, path: 'huge.txt', content: 'x' },
            { root, path: '../outside.txt', content: 'x' },
            { root, path: 'src/../../outside.txt', content: 'x' },
            { root, path: 'x.txt', isDir: true },
            { root, path: 'x.txt', binary: true, content: 'eA==' },
            { root, path: 'README.md/x', content: 'x' },
            { root, path: '' }, { root, path: '//' },
            { root: { kind: 'ROOT_KIND_REPO', id: 'no-such-repo' }, path: 'x' },
            { root: { kind: 'ROOT_KIND_REPO', id: 'no-such-repo' }, path: 'x', binary: true },
            { root: { kind: 'ROOT_KIND_REPO' }, path: 'x' }, { path: 'x' }, { root: { id: REPO }, path: 'x' },
            { root: { kind: 'ROOT_KIND_SERVER' }, path: '/tmp/x' }, { root: { kind: 'ROOT_KIND_PROJECT', id: REPO }, path: 'x' },
            { root: { kind: 99, id: REPO }, path: 'x' },
        ]) {await compare('CreateFile', req);}
        // An absolute path becomes one in the repo. Its name is this run's temp folder, so the snapshot has none of it.
        const absolute = path.join(base, 'abs.txt');
        await compare('CreateFile', { root, path: absolute, content: 'x' }, json, false);
        await compare('DeleteFile', { root, path: absolute.split(path.sep)[1] }, json, false);
        const found = answer(await compare('SearchFiles', { root, query: 'fresh' })) as { results?: { path: string }[] };
        expect(found.results?.map(r => r.path)).toContain('fresh.md');

        for (const req of [
            { root, path: 'fresh.md', updateMask: 'content', content: 'changed é\n' },
            { root, path: 'fresh.md', updateMask: 'content', content: 'with base\n', baseRevision: '123' },
            { root, path: 'brand/new.md', updateMask: 'content', content: 'made by a write\n' },
            { root, path: 'fresh.md', updateMask: 'content,path', content: 'then refused\n', file: { path: 'moved.md' } },
            { root, path: 'fresh.md', updateMask: 'path', file: { path: 'moved.md' } },
            { root, path: 'fresh.md', updateMask: 'path' },
            { root, path: 'fresh.md', updateMask: 'pinned', file: { pinned: true } },
            { root, path: 'fresh.md', updateMask: 'order' }, { root, updateMask: 'order' },
            { root, path: 'fresh.md', updateMask: 'noteChat' }, { root, path: 'fresh.md', updateMask: 'noteChat,content' },
            { root, path: 'fresh.md', updateMask: 'name,taskStatus' }, { root, path: 'fresh.md' }, { root, updateMask: 'content' },
            { root, path: 'fresh.md', updateMask: 'content', binary: true, content: 'eA==' },
            { root, path: '../fresh.md', updateMask: 'content', content: 'x' },
            { root, path: 'src', updateMask: 'content', content: 'x' },
            { root, path: 'README.md/x', updateMask: 'content', content: 'x' },
            { root: { kind: 'ROOT_KIND_REPO', id: 'no-such-repo' }, path: 'x', updateMask: 'content' },
            { root: { kind: 'ROOT_KIND_SERVER' }, path: 'x', updateMask: 'content' },
        ]) {await compare('UpdateFile', req);}

        for (const req of [
            { root, path: 'brand/new.md' }, { root, path: 'new' }, { root, path: 'missing.md' }, { root, path: '../x' }, { root, path: '.git' },
            { root, path: '.git/HEAD' }, { root, path: '' }, { root, path: '/' }, { root, path: '.' }, { root, path: 'src/../..' },
            { root: { kind: 'ROOT_KIND_REPO', id: VIRTUAL }, path: 'x' }, { root: { kind: 'ROOT_KIND_REPO', id: 'no-such-repo' }, path: 'x' },
            { root: { kind: 'ROOT_KIND_SERVER' }, path: 'x' },
        ]) {await compare('DeleteFile', req);}

        await compare('CreateFile', Buffer.from(toBinary(CreateFileRequestSchema, create(CreateFileRequestSchema, { root: { kind: RootKind.REPO, id: REPO }, path: 'p.md', content: 'proto' }))), proto);
    }, 120_000);

    it('searches text the same either way', async () => {
        const search = (req: object) => compare('SearchFiles', { root, content: true, ...req });
        for (const req of [
            { query: 'foo' }, { query: 'FOO', caseSensitive: true }, { query: 'foo', wholeWord: true }, { query: 'fo+d?', regex: true },
            { query: 'foo\\s+bar', regex: true }, { query: 'foo\\nconst', regex: true }, { query: '😀' }, { query: 'é' },
            { query: 'foo', path: 'src' }, { query: 'foo', path: '/src/' }, { query: 'foo', path: './src' }, { query: 'foo', path: 'missing' },
            { query: 'foo', path: '../x' }, { query: 'foo', path: 'README.md' }, { query: 'foo', limit: 9999 },
            { query: 'foo', limit: -1 }, { query: 'foo', showIgnored: true }, { query: 'foo', include: ['*.ts'] }, { query: 'foo', exclude: ['src/**'] },
            { query: 'foo', include: ['['] }, { query: 'foo', trackedOnly: true }, { query: 'foo', trackedOnly: true, includeUntracked: true },
            { query: '(', regex: true }, { query: '' }, {}, { query: 'nothing matches this' },
        ]) {await search(req);}
        await compare('SearchFiles', { root: { kind: 'ROOT_KIND_REPO', id: 'no-such-repo' }, query: 'foo', content: true });
        await compare('SearchFiles', { root: { kind: 'ROOT_KIND_SERVER' }, query: 'foo', content: true });
        await compare('SearchFiles', { root: { kind: 'ROOT_KIND_REPO' }, query: 'foo', content: true });
        // A search cut short walks the tree in parallel and stops, so which files make the cut
        // differs from run to run: compare its size, and that each row is a real hit.
        type Found = { results: Array<{ path: string; line: number }>; truncated?: boolean };
        const all = answer(await search({ query: 'foo' })) as Found;
        for (const url of [node.url, rust.url]) {
            const cut = await post(url, 'SearchFiles', json, JSON.stringify({ root, content: true, query: 'foo', limit: 3 }));
            const body = answer(cut) as Found;
            expect([cut.status, body.results.length, body.truncated]).toEqual([200, 3, true]);
            for (const row of body.results) {expect(all.results).toContainEqual(expect.objectContaining({ path: row.path, line: row.line }));}
        }
        const found = answer(await search({ query: 'foo', path: 'src' })) as { results: unknown[] };
        expect(found.results.length).toBeGreaterThan(0);
        await compare('SearchFiles', Buffer.from(toBinary(SearchFilesRequestSchema, create(SearchFilesRequestSchema, { root: { kind: RootKind.REPO, id: REPO }, query: 'foo', content: true }))), proto);
    }, 120_000);

    it('finds files by name the same either way', async () => {
        const find = (req: object) => compare('SearchFiles', { root, ...req });
        for (const req of [
            { query: 'a' }, { query: 'srcb' }, { query: 'B.TS' }, { query: 'README' }, { query: 'é' }, { query: 'x', showIgnored: true }, { query: 'x' }, { query: 'src/a' }, { query: 'a b' }, { query: ' ' },
            { query: 't', limit: 1 }, { query: 't', limit: -1 }, { query: 't', limit: 9999 }, { query: 't', path: 'src' }, { query: 't', path: '/src/' }, { query: 't', path: './src' }, { query: 't', path: 'src/deep' },
            { query: 't', path: 'missing' }, { query: 't', path: 'README.md' }, { query: 't', path: '../x' }, { query: 't', path: '.' }, { query: 'nothing matches this' }, { query: '' }, {},
            { query: 't', root: { kind: 'ROOT_KIND_REPO', id: 'no-such-repo' } }, { query: '', root: { kind: 'ROOT_KIND_REPO', id: 'no-such-repo' } }, { query: 't', root: { kind: 'ROOT_KIND_REPO' } }, { query: 't', root: { kind: 'ROOT_KIND_REPO', id: VIRTUAL } },
        ]) {await find(req);}
        const listed = answer(await compare('ListFiles', { root, recursive: true })) as { files: { path: string }[] };
        expect(listed.files.map(file => file.path)).toContain('src/deep/b.ts');
        for (const req of [{ showIgnored: true }, { path: '.' }, { path: '/' }, { path: '/.' }, { path: './' }, { path: '..' }, { path: 'src' }]) {await compare('ListFiles', { root, recursive: true, ...req });}
        await compare('ListFiles', { root: { kind: 'ROOT_KIND_REPO', id: 'no-such-repo' }, recursive: true });
        // A write shows in the next search.
        await compare('CreateFile', { root, path: 'late/zebra.md', content: 'x' });
        expect(answer(await find({ query: 'zebra' })).results).toHaveLength(1);
        await compare('DeleteFile', { root, path: 'late' });
        expect(answer(await find({ query: 'zebra' })).results).toBeUndefined();
    }, 120_000);

    it('searches a project the same either way', async () => {
        const SECOND = 'ws-rust-front-second', GONE = 'ws-rust-front-gone', BROKEN = 'ws-rust-front-broken';
        const ids: string[] = [];
        for (const [side, front] of [node, rust].entries()) {
            const transport = createCocTransport({ baseUrl: front.url });
            const projects = createCocClient(ProjectService, transport);
            for (const [id, name] of [[SECOND, 'second'], [GONE, 'gone'], [BROKEN, 'broken']]) {
                const dir = path.join(base, String(side), name);
                fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
                fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'foo\nfoo foo\n');
                fs.writeFileSync(path.join(dir, `${name} é.md`), 'one foo\n');
                await projects.createRepo({ rootPath: dir, name, id });
            }
            ids.push((await projects.createProject({ name: 'Searched', repoIds: [REPO, SECOND, GONE, BROKEN] })).project!.id);
            await projects.createProject({ name: 'Empty' });
            await projects.deleteRepo({ id: GONE });
            fs.rmSync(path.join(base, String(side), 'broken'), { recursive: true });
        }
        expect(ids[0]).toBe(ids[1]);
        const none = () => path.join(base, 'none');
        const project = { kind: 'ROOT_KIND_PROJECT', id: ids[0] };
        const find = (req: object) => same(none, 'SearchFiles', { root: project, ...req });
        for (const req of [
            { query: 'a' }, { query: 'a.ts' }, { query: 'é' }, { query: 'a', limit: 1 }, { query: 'a', limit: 3 }, { query: 'a', limit: -1 }, { query: 'a', limit: 9999 }, { query: 'x', showIgnored: true },
            { query: 'a', path: 'src' }, { query: 'nothing matches this' }, { query: '' }, {},
        ]) {await find(req);}
        for (const req of [
            { query: 'foo' }, { query: 'foo', caseSensitive: true }, { query: 'fo+', regex: true }, { query: 'foo', wholeWord: true }, { query: 'foo\\nfoo', regex: true }, { query: 'foo', trackedOnly: true }, { query: 'foo', trackedOnly: true, includeUntracked: true },
            { query: 'foo', include: ['*.ts'] }, { query: 'foo', exclude: ['src/**'] }, { query: 'foo', include: ['['] }, { query: '(', regex: true }, { query: 'foo', limit: 9999 }, { query: 'foo', limit: -1 },
            { query: 'foo', path: 'src' }, { query: 'foo', showIgnored: true }, { query: 'nothing matches this' }, { query: '' },
        ]) {await find({ ...req, content: true });}
        const [, found] = await find({ query: 'foo', content: true }) as { results: { repoId: string }[]; project: { memberCount: number } }[];
        expect([...new Set(found.results.map(row => row.repoId))].sort()).toEqual([REPO, SECOND].sort());
        for (const id of ['group-empty', 'group-none', 'no-such-project', '']) {
            for (const content of [false, true]) {await find({ root: { ...project, id }, query: 'foo', content });}
        }
        for (const method of ['ListFiles', 'GetFile', 'CreateFile']) {await same(none, method, { root: project, path: 'x' });}
    }, 120_000);

    it('previews files the same either way', async () => {
        const PNG = Buffer.from('iVBORw0KGgo=', 'base64');
        const PROJECT_MEMBER = 'ws-rust-front-preview-member';
        const projects: string[] = [];
        for (const [side, front] of [node, rust].entries()) {
            const write = (file: string, content: string | Buffer) => {
                fs.mkdirSync(path.dirname(path.join(repos[side], file)), { recursive: true });
                fs.writeFileSync(path.join(repos[side], file), content);
            };
            write('previews/long.txt', Array.from({ length: 700 }, (_, n) => `line ${n}`).join('\n'));
            write('previews/page.html', '<p>é</p>');
            write('previews/small.PNG', PNG);
            write('previews/large.png', Buffer.alloc(2 * 1024 * 1024 + 1));
            write('previews/doc.pdf', '%PDF');
            write('previews/empty', '');
            for (let n = 0; n < 35; n++) {write(`previews/many/f${n}.txt`, 'x');}
            fs.symlinkSync('/etc', path.join(repos[side], 'previews', 'out'), 'dir');
            const member = path.join(base, String(side), 'member');
            fs.mkdirSync(path.join(member, 'src'), { recursive: true });
            fs.writeFileSync(path.join(member, 'src', 'only-here.ts'), 'x\n');
            fs.writeFileSync(path.join(member, 'README.md'), 'member\n');
            const client = createCocClient(ProjectService, createCocTransport({ baseUrl: front.url }));
            await client.createRepo({ rootPath: member, name: 'member', id: PROJECT_MEMBER });
            projects.push((await client.createProject({ name: 'Previewed', repoIds: [REPO, PROJECT_MEMBER] })).project!.id);
        }
        expect(projects[0]).toBe(projects[1]);
        const none = () => path.join(base, 'none');
        const own = (text: string, side: number) => text.replaceAll(path.join(base, String(side)), 'BASE').replace(/"mtimeMs":[\d.]+/g, '"mtimeMs":0');
        const get = (request: object | ((side: number) => object)) => same(none, 'GetFile', request, own);
        const views = ['FILE_VIEW_PREVIEW', 'FILE_VIEW_STAT', 'FILE_VIEW_HTML', 'FILE_VIEW_IDENTITY'];
        const names = [
            'README.md', 'src', '.', 'src/deep/../a.ts', 'none.txt', 'README.md/x', '../outside', '/etc/passwd', 'bin.dat', 'huge.txt', 'previews/long.txt', 'previews/page.html', 'previews/page.html?x#y', 'previews/small.PNG', 'previews/large.png',
            'previews/doc.pdf', 'previews/empty', 'previews/many', 'previews/out/passwd', 'previews/out', 'src//a.ts', 'file:///etc/x.html', 'file://host/x.html', 'a\0b', '',
        ];
        for (const view of views) {
            for (const at of names) {await get({ root, path: at, view });}
            // Not an HTML file on any disk.
            if (view === 'FILE_VIEW_HTML') {await get({ root, path: 'readme.MD', view });} else {caseOnly(await same(none, 'GetFile', { root, path: 'readme.MD', view }, own, false));}
            await get(side => ({ root, path: path.join(repos[side], 'previews', 'page.html'), view }));
            await get(side => ({ root, path: `file://${path.join(repos[side], 'previews', 'page.html')}`, view }));
            await get(side => ({ root, path: path.join([node, rust][side].dataDir, 'config.yaml'), view }));
            for (const at of ['src/only-here.ts', 'README.md', 'none.ts', '../x', 'src']) {await get({ root: { ...root, id: projects[0] }, path: at, view });}
            await get(side => ({ root: { ...root, id: projects[0] }, path: path.join(base, String(side), 'member', 'README.md'), view }));
            for (const at of ['src/in-box.ts', 'one/src/in-box.ts', 'none.ts', '../x']) {await get({ root: { ...root, id: SANDBOX }, path: at, view });}
            for (const other of [{ kind: root.kind, id: 'no-such-repo' }, { kind: root.kind }, { kind: 'ROOT_KIND_NOTES', id: REPO }, { kind: 'ROOT_KIND_SERVER' }]) {await get({ root: other, path: 'README.md', view });}
            await get({ path: 'README.md', view });
        }
        for (const lines of [0, 1, 3, 500, 9999, -1]) {
            for (const at of ['previews/long.txt', 'README.md', 'crlf.txt', 'previews/empty']) {await get({ root, path: at, view: views[0], lines });}
        }
        const boxed = await get({ root: { ...root, id: SANDBOX }, path: 'src/in-box.ts', view: views[0] }) as { preview: { lines: string[] } }[];
        expect(boxed.map(got => got.preview.lines)).toEqual([['boxed'], ['boxed']]);
        for (const repo of repos) {fs.unlinkSync(path.join(repo, 'previews', 'out'));} // the other tests read every file
    }, 120_000);

    it('reads files by their server path the same either way', async () => {
        const server = { kind: 'ROOT_KIND_SERVER' };
        const none = () => path.join(base, 'none');
        const own = (text: string, side: number) => text.replaceAll(path.join(base, String(side)), 'BASE');
        const get = (request: object | ((side: number) => object)) => same(none, 'GetFile', request, own);
        for (const file of ['README.md', 'src/a.ts', 'bin.dat', 'huge.txt', 'src', 'none', 'src/../crlf.txt']) {await get(side => ({ root: server, path: path.join(repos[side], file) }));}
        await get(side => ({ root: server, path: path.join([node, rust][side].dataDir, 'preferences-none.json') }));
        for (const at of ['', ' ', '/etc/passwd', '~/no-such-file', '/']) {await get({ root: server, path: at });}
        const logged = log.length;
        await get({ root: server, path: 'relative/none.txt' });
        log.length = logged; // whether the servers' working folder is trusted depends on the machine
        // Roots and paths that name no file.
        for (const req of [{}, { path: 'x' }, { root }, { root, path: '/' }, { root: { kind: root.kind }, path: 'x' }, { root: { id: REPO }, path: 'x' }, { root: { kind: 99, id: REPO }, path: 'x' }, { root: { kind: 'ROOT_KIND_PROJECT', id: REPO }, path: 'x' }, { root: { kind: 'ROOT_KIND_PROJECT' } }]) {
            await compare('GetFile', req);
            await compare('ListFiles', req);
        }
    }, 120_000);

    it.skipIf(process.platform !== 'linux')('shows a file in the file manager the same either way', async () => {
        for (const req of [
            { root, path: '../x' }, { root, path: '/etc/passwd' }, { root, path: '' }, { root: { kind: 'ROOT_KIND_REPO' }, path: 'x' }, { root: { kind: 'ROOT_KIND_REPO', id: 'no-such-repo' }, path: 'x' }, { root: { kind: 'ROOT_KIND_NOTES', id: REPO }, path: 'x' }, {},
        ]) {await compare('RevealFile', req);}
        for (const at of ['src/deep/b.ts', 'README.md', 'src/', '.', 'not-there/x.md']) {
            const opened = [];
            for (const [side, front] of [node, rust].entries()) {
                const log = path.join(base, `opened-${side}`);
                fs.rmSync(log, { force: true });
                expect((await post(front.url, 'RevealFile', json, JSON.stringify({ root, path: at }))).status).toBe(200);
                await vi.waitFor(() => expect(fs.existsSync(log)).toBe(true), 10_000);
                opened.push(fs.readFileSync(log, 'utf8').replaceAll(path.join(base, String(side)), 'BASE'));
            }
            // The folder it opens, and no switch of the CoC server's in its environment.
            expect(opened[1], at).toBe(opened[0]);
            expect(opened[1]).toMatch(/^BASE\S*\n$/);
        }
    }, 120_000);

    it('replaces text the same either way', async () => {
        const target = (line: number, text: string, start: number, end: number) => ({ line, text, startColumn: start, endColumn: end });
        for (const req of [
            { root, query: 'foo', replacement: 'baz', files: [{ path: 'src/a.ts', targets: [target(1, 'export const foo = 1;', 13, 16), target(2, 'const food = foo + 2;', 13, 16)] }] },
            { root, query: 'foo', replacement: 'BAR', preserveCase: true, files: [{ path: 'README.md', targets: [target(2, 'foo bar FOO', 8, 11)] }] },
            { root, query: 'f(o+)', replacement: '$1x', regex: true, files: [{ path: 'crlf.txt', targets: [target(1, 'one foo', 4, 7)] }] },
            { root, query: 'foo', replacement: 'x', files: [{ path: 'src/deep/b.ts', targets: [target(1, 'changed', 0, 3)] }, { path: 'gone.ts', targets: [target(1, 'foo', 0, 3)] }, { path: 'bin.dat', targets: [target(1, 'foo', 0, 3)] }, { path: 'huge.txt', targets: [target(1, 'foo', 0, 3)] }, { path: 'src', targets: [target(1, 'foo', 0, 3)] }] },
            { root, query: 'a\nb', files: [{ path: 'README.md', targets: [target(1, 'a', 0, 1)] }] },
            { root, query: '', files: [] }, { root, query: 'foo', files: [{ path: '', targets: [] }] }, { root, query: 'foo', files: [{ path: 'x', targets: [] }] },
            { root, query: 'foo', files: [{ path: '../x', targets: [target(1, 'foo', 0, 3)] }] }, { root, query: 'foo', files: [{ path: 'x', targets: [target(0, 'foo', 0, 3)] }] },
            { root, query: 'foo', files: [{ path: '/etc/passwd', targets: [target(1, 'foo', 0, 3)] }] },
            { root, query: 'foo', files: [] },
            { root: { kind: 'ROOT_KIND_REPO', id: 'no-such-repo' }, query: 'foo', files: [] }, { root: { kind: 'ROOT_KIND_REPO' }, query: 'foo' },
            { root: { kind: 'ROOT_KIND_NOTES', id: REPO }, query: 'foo' }, { query: 'foo' },
        ]) {await compare('ReplaceText', req);}
    }, 120_000);

    it('keeps the notes roots the same either way', async () => {
        const list = () => compare('ListRoots', { kind: 'ROOT_KIND_NOTES', id: REPO });
        await list();
        for (const req of [
            { kind: 'ROOT_KIND_NOTES', id: REPO, path: 'docs' }, { kind: 'ROOT_KIND_NOTES', id: REPO, path: 'docs/' }, { kind: 'ROOT_KIND_NOTES', id: REPO, path: './src' },
            { kind: 'ROOT_KIND_NOTES', id: REPO, path: '../x' }, { kind: 'ROOT_KIND_NOTES', id: REPO, path: '/abs' }, { kind: 'ROOT_KIND_NOTES', id: REPO, path: 'C:\\x' },
            { kind: 'ROOT_KIND_NOTES', id: REPO, path: '   ' }, { kind: 'ROOT_KIND_NOTES', id: REPO, path: '' }, { kind: 'ROOT_KIND_NOTES', path: 'docs' },
            { kind: 'ROOT_KIND_NOTES', id: 'no-such-repo', path: 'docs' }, { kind: 'ROOT_KIND_REPO', id: REPO, path: 'docs' }, {},
        ]) {await compare('CreateRoot', req);}
        await list();
        for (let n = 0; n < 10; n++) {await compare('CreateRoot', { kind: 'ROOT_KIND_NOTES', id: REPO, path: `more/${n}` });}
        await list();
        for (const name of ['more/3', 'more/3', 'docs/', '', 'default', 'task:nope', 'missing']) {
            await compare('DeleteRoot', { root: { kind: 'ROOT_KIND_NOTES', id: REPO, name } });
        }
        await compare('DeleteRoot', { root: { kind: 'ROOT_KIND_NOTES', name: 'docs' } });
        await compare('DeleteRoot', { root: { kind: 'ROOT_KIND_NOTES', id: 'no-such-repo', name: 'docs' } });
        await compare('DeleteRoot', {});
        for (const req of [{ kind: 'ROOT_KIND_NOTES', id: 'no-such-repo' }, { kind: 'ROOT_KIND_NOTES' }, { id: REPO }, { kind: 'ROOT_KIND_NOTES', id: VIRTUAL }]) {
            await compare('ListRoots', req);
        }
        const roots = answer(await list()) as { roots: unknown[] };
        // The default root, and the added ones up to the limit, less the removed ones.
        expect(roots.roots.length).toBe(9);
        // The saved preference is the same file on both sides.
        const saved = [node, rust].map(front => fs.readFileSync(path.join(front.dataDir, 'repos', REPO, 'preferences.json'), 'utf8'));
        expect(saved[1]).toBe(saved[0]);
    }, 120_000);

    type Row = { path?: string; revision?: string };
    /**
     * {@link compare} for files outside the repo: what differs between two
     * servers (data folder, times, the random part of an attachment's name
     * and what `mask` replaces) is masked, `dir` is compared too, and each front's own answer comes back.
     */
    const same = async (dir: (front: RustFront) => string, method: string, request: object | ((side: number) => object), mask = (text: string, _side: number) => text, kept = true): Promise<Record<string, unknown>[]> => {
        const seen = [];
        const answers = [];
        for (const [side, front] of [node, rust].entries()) {
            const body = JSON.stringify(typeof request === 'function' ? request(side) : request);
            const got = await post(front.url, method, json, body);
            const plain = (text: string) => {
                for (const own of [front.dataDir, fs.realpathSync.native(front.dataDir), repos[side]]) {text = text.replaceAll(JSON.stringify(own).slice(1, -1), 'OWN');}
                return mask(text, side)
                    .replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, '"TIME"').replace(/"((?:baseR|r)evision)":"\d{10,}[\d.]*"/g, '"$1":"TIME"')
                    .replace(/"freeBytes":"\d+"/g, '"freeBytes":"FREE"').replace(/\d{10,}[-_][\w-]+?(?=\.\w+)|[0-9a-f]{8}-[0-9a-f-]{27}/g, 'RANDOM');
            };
            const text = got.body.toString();
            answers.push(JSON.parse(text) as Record<string, unknown>);
            const files = fs.existsSync(dir(front)) ? tree(dir(front)) : {};
            seen.push({
                body: plain(body), status: got.status,
                answer: got.status >= 500 ? answers[side].code : plain(text),
                files: JSON.parse(plain(JSON.stringify(files))) as object,
            });
        }
        expect(seen[1], method).toEqual(seen[0]);
        if (kept) {keep(`${method} ${seen[1].body}`, seen[1].status, JSON.stringify(seen[1].answer));}
        return answers;
    };

    it('keeps notes the same either way', async () => {
        const dir = (front: RustFront) => path.join(front.dataDir, 'repos', REPO);
        const call = (method: string, request: object | ((side: number) => object)) => same(dir, method, request);
        const notes = { kind: 'ROOT_KIND_NOTES', id: REPO };
        const list = async () => {
            await call('ListFiles', { root: notes, recursive: true });
            await call('ListFiles', { root: notes, noteChats: true });
        };
        await list();
        for (const req of [
            { path: 'Book', isDir: true }, { path: 'Book', isDir: true }, { path: 'Book/Part', isDir: true }, { path: 'Book/Part/one.md', content: '# One\nfoo Foo\n' },
            { path: 'Book/Part/one.md' }, { path: 'Book/two.md' }, { path: '/loose/' }, { path: '../x.md' }, { path: '.hidden' }, { path: 'Missing/deep/x.md', content: 'x' }, { path: '' },
            { path: 'Plans', isDir: true }, { path: '2024', isDir: true }, { path: '10', isDir: true },
            { path: 'shot.png', binary: true, content: 'iVBORw0KGgo=' }, { path: 'shot.exe', binary: true, content: 'eA==' }, { path: 'x', isDir: true, binary: true },
        ]) {await call('CreateFile', { root: notes, ...req });}
        await list();
        for (const req of [
            {}, { path: 'Book' }, { path: 'Book/' }, { path: 'Book', recursive: true }, { path: 'Nope' }, { path: 'Book/two.md' }, { noteChats: true, path: 'Book' },
        ]) {await call('ListFiles', { root: notes, ...req });}
        for (const req of ['Book/Part/one.md', '/Book/two.md', 'Book', 'none.md', '../x', '', '/etc/passwd'].map(at => ({ root: notes, path: at }))) {
            await call('GetFile', req);
        }
        caseOnly(await same(dir, 'GetFile', { root: notes, path: 'Book/Part/One.md' }, undefined, false));
        await call('GetFile', (side: number) => ({ root: notes, path: path.join(repos[side], 'README.md') }));

        const update = (at: string, updateMask: string, more: object = {}) => call('UpdateFile', { root: notes, path: at, updateMask, ...more });
        const [first, second] = await call('GetFile', { root: notes, path: 'Book/Part/one.md' });
        const revisions = [first, second].map(got => (got.file as Row).revision);
        const write = { root: notes, path: 'Book/Part/one.md', updateMask: 'content', content: 'changed foo é😀 FOO\n' };
        await call('UpdateFile', side => ({ ...write, baseRevision: revisions[side] }));
        await update('Book/Part/one.md', 'content', { content: 'stale', baseRevision: '1' });
        for (const baseRevision of ['x', '0x10', ' ', 'Infinity']) {await update('Book/Part/one.md', 'content', { content: 'bad', baseRevision });}
        for (const [at, mask, more] of [
            ['Book/new.md', 'content', { content: 'made by a write' }], ['Book/two.md', 'content', { content: 'eA==', binary: true }], ['../x.md', 'content', { content: 'x' }],
            ['Book', 'content', { content: 'x' }], ['', 'content', {}], ['Book/two.md', '', {}], ['Book/two.md', 'title', {}], ['Book/two.md', 'pinned', { file: { pinned: true } }],
            ['Book/Part/one.md', 'noteChat', { file: { noteChat: { chatId: ' chat-1 ' } } }], ['Book', 'note_chat', { file: { noteChat: { chatId: 'chat-2' } } }],
            ['10', 'noteChat', { file: { noteChat: { chatId: 'c10' } } }], ['2024', 'noteChat', { file: { noteChat: { chatId: 'c2024' } } }], ['02', 'noteChat', { file: { noteChat: { chatId: 'c02' } } }],
            ['../x', 'noteChat', { file: { noteChat: { chatId: 'c' } } }], ['', 'noteChat', {}], ['Book', 'noteChat,content', {}], ['02', 'noteChat', {}],
            ['Book', 'order', { file: { order: ['two.md', 'Part', 'new.md'] } }], ['', 'order', { file: { order: ['Book', '10', 'Plans'] } }], ['Nope', 'order', { file: { order: ['x'] } }], ['Book', 'order', {}],
        ] as [string, string, object][]) {await update(at, mask, more);}
        await list();

        const find = (query: string, more: object = {}) => call('SearchFiles', { root: notes, query, ...more });
        for (const query of ['foo', 'FOO', 'one', '😀', 'made by', 'nothing here', '']) {
            await find(query);
            await find(query, { content: true });
        }
        await find('o', { limit: 1 });
        await find('o', { limit: 1, content: true });

        for (const [at, to] of [
            ['Book/Part/one.md', 'Book/Part/uno.md'], ['Book', 'Shelf'], ['Shelf/two.md', 'Shelf/new.md'], ['Plans', 'Other'], ['none.md', 'x.md'], ['Shelf', '../x'], ['Shelf', ''], ['Shelf', 'Shelf'],
        ]) {await update(at, 'path', { file: { path: to } });}
        await update('Shelf/two.md', 'content,path', { content: 'both', file: { path: 'Shelf/both.md' } });
        await list();
        for (const at of ['Shelf/Part/uno.md', 'Plans', 'none.md', '../x', '', 'Shelf', '10']) {await call('DeleteFile', { root: notes, path: at });}
        await list();

        // An added root, in the repo.
        await call('CreateRoot', { kind: 'ROOT_KIND_NOTES', id: REPO, path: 'src' });
        const added = { ...notes, name: 'src' };
        await call('CreateFile', { root: added, path: 'deep/page.md', content: 'foo in src' });
        for (const [method, req] of [
            ['ListFiles', { recursive: true }], ['GetFile', { path: 'deep/page.md' }], ['GetFile', { path: '/etc/passwd' }], ['SearchFiles', { query: 'foo', content: true }],
            ['CreateFile', { path: 'Plans', isDir: true }], ['DeleteFile', { path: 'Plans' }], ['UpdateFile', { path: 'deep/page.md', updateMask: 'path', file: { path: 'deep/moved.md' } }], ['DeleteFile', { path: 'deep/moved.md' }],
        ] as [string, object][]) {await call(method, { root: added, ...req });}

        for (const root of [{ ...notes, name: 'nope' }, { ...notes, name: 'default' }, { ...notes, id: 'no-such-repo' }, { kind: 'ROOT_KIND_NOTES' }, { ...notes, id: VIRTUAL }]) {
            for (const [method, req] of [
                ['ListFiles', {}], ['ListFiles', { noteChats: true }], ['GetFile', { path: 'x.md' }], ['CreateFile', { path: 'y.md' }], ['DeleteFile', { path: 'z.md' }], ['SearchFiles', { query: 'x' }],
                ['UpdateFile', { path: 'x.md', updateMask: 'content' }], ['UpdateFile', { path: 'x.md', updateMask: 'noteChat', file: { noteChat: { chatId: 'c' } } }],
            ] as [string, object][]) {await call(method, { root, ...req });}
        }
    }, 120_000);

    it('keeps project files the same either way', async () => {
        const ids: string[] = [];
        for (const front of [node, rust]) {
            const projects = createCocClient(ProjectService, createCocTransport({ baseUrl: front.url }));
            ids.push((await projects.createProject({ name: 'Shared' })).project!.id);
        }
        const dir = (front: RustFront) => path.join(front.dataDir, 'repos', ids[front === node ? 0 : 1]);
        const files = (side: number) => ({ kind: 'ROOT_KIND_PROJECT_FILES', id: ids[side] });
        // The project's own settings hold its random id and times; its pins show in the lists.
        const shared = (front: RustFront) => path.join(dir(front), 'files');
        const call = (method: string, request: object) => same(shared, method, side => ({ root: files(side), ...request }));
        const list = () => call('ListFiles', { recursive: true });
        expect(ids[0]).toBe(ids[1]);
        await call('ListFiles', {});
        for (const req of [
            { path: 'a.md', content: '# A\n' }, { path: 'a.md', content: 'x' }, { path: 'docs', isDir: true }, { path: 'docs', isDir: true }, { path: 'docs/deep/b.txt', content: 'b é' },
            { path: 'pic.png', content: 'iVBORw0KGgo=', binary: true }, { path: '../x', content: 'x' }, { path: '/abs/' }, { path: '' }, { path: 'a.md/x', content: 'x' }, { path: 'new/dir', isDir: true }, { path: 'data.json', content: '{}' },
        ]) {await call('CreateFile', req);}
        await list();
        for (const req of [{}, { path: 'docs' }, { path: '/docs/', recursive: true }, { path: 'nope' }, { path: 'a.md' }, { path: '../x' }, { noteChats: true }]) {await call('ListFiles', req);}
        for (const at of ['a.md', 'docs', 'docs/deep/b.txt', 'pic.png', 'data.json', 'none', '../x', '']) {await call('GetFile', { path: at });}
        const revisions = (await call('GetFile', { path: 'a.md' })).map(got => (got.file as Row).revision);
        const write = { path: 'a.md', updateMask: 'content', content: 'changed' };
        await same(shared, 'UpdateFile', side => ({ root: files(side), ...write, baseRevision: revisions[side] }));
        for (const req of [
            { ...write, baseRevision: 'old' }, { ...write, path: 'none', baseRevision: 'old' }, { ...write, path: 'made.md' }, { ...write, content: 'eA==', binary: true }, { ...write, path: 'docs' },
            { path: 'a.md', updateMask: 'pinned', file: { pinned: true } }, { path: 'docs/deep/b.txt', updateMask: 'pinned', file: { pinned: true } }, { path: 'docs', updateMask: 'pinned', file: { pinned: true } },
            { path: 'none', updateMask: 'pinned', file: { pinned: true } }, { path: 'none', updateMask: 'pinned' }, { path: 'a.md', updateMask: 'order' }, { path: 'a.md', updateMask: 'noteChat' },
            { path: 'a.md', updateMask: 'path', file: { path: 'moved.md' } }, { path: 'docs', updateMask: 'path', file: { path: 'papers' } }, { path: 'moved.md', updateMask: 'path', file: { path: 'made.md' } },
            { path: 'none', updateMask: 'path', file: { path: 'x' } }, { path: 'papers', updateMask: 'path', file: { path: 'papers/in' } }, { path: 'moved.md', updateMask: 'path', file: { path: '../x' } },
            { path: 'moved.md', updateMask: 'path' }, { path: 'made.md', updateMask: 'content,path,pinned', content: 'all', file: { path: 'all.md', pinned: true } }, { path: 'all.md' },
        ]) {
            await call('UpdateFile', req);
            await list();
        }
        for (const req of [{ query: 'M' }, { query: 'b', path: 'papers' }, { query: 'm', limit: 1 }, { query: 'none' }, { query: '' }, { query: 'a', content: true }, { query: 'a', path: 'nope' }]) {await call('SearchFiles', req);}
        for (const at of ['papers', 'all.md', 'none', '../x', '']) {
            await call('DeleteFile', { path: at });
            await list();
        }
        for (const [method, req] of [['ListFiles', {}], ['GetFile', { path: 'x' }], ['CreateFile', { path: 'x' }], ['DeleteFile', { path: 'x' }], ['SearchFiles', { query: 'x' }], ['UpdateFile', { path: 'x', updateMask: 'path', file: { path: 'y' } }]] as [string, object][]) {
            await same(shared, method, { root: { kind: 'ROOT_KIND_PROJECT_FILES', id: 'group-none' }, ...req });
            await same(shared, method, { root: { kind: 'ROOT_KIND_PROJECT_FILES' }, ...req });
        }
    }, 120_000);

    it('keeps task folders the same either way', async () => {
        const OTHER = 'ws-rust-front-other';
        const others = [0, 1].map(side => path.join(base, String(side), 'other'));
        for (const [side, front] of [node, rust].entries()) {
            fs.mkdirSync(path.join(repos[side], '.vscode', 'tasks'), { recursive: true });
            fs.writeFileSync(path.join(repos[side], '.vscode', 'tasks', 'extra.md'), '---\nstatus: future\n---\n# Extra\n');
            fs.mkdirSync(others[side]);
            const projects = createCocClient(ProjectService, createCocTransport({ baseUrl: front.url }));
            await projects.createRepo({ rootPath: others[side], name: 'other', id: OTHER });
        }
        const dir = (front: RustFront) => path.join(front.dataDir, 'repos');
        const tasks = { kind: 'ROOT_KIND_TASKS', id: REPO };
        const call = async (method: string, request: object | ((side: number) => object)) => {
            const answers = await same(dir, method, request);
            expect(tree(repos[1]), `files after ${method}`).toEqual(tree(repos[0]));
            return answers;
        };
        const list = async () => {
            await call('ListFiles', { root: tasks });
            await call('ListFiles', { root: { ...tasks, id: OTHER } });
        };
        await list();
        for (const req of [
            { path: 'feature', isDir: true }, { path: 'feature', isDir: true }, { path: 'feature/part', isDir: true }, { path: '', isDir: true }, { path: '../out', isDir: true }, { path: 'none/x', isDir: true },
            { path: 'one.md' }, { path: 'one.md' }, { path: 'feature/two.plan.md' }, { path: 'feature/two.spec.md' }, { path: 'feature\\back.MD' }, { path: 'a.b.c.md' }, { path: '.md' }, { path: 'x..md' },
            { path: 'one.txt' }, { path: 'x.md', content: 'x' }, { path: 'x.md', binary: true }, { path: '../x.md' }, { path: 'none/x.md' }, { path: '' }, { path: 'feature/README.md' },
        ]) {await call('CreateFile', { root: tasks, ...req });}
        await list();
        await call('CreateFile', { root: { ...tasks, name: '/x' }, path: 'x.md' });
        for (const req of [{ path: 'feature' }, { recursive: true }, { noteChats: true }]) {await call('ListFiles', { root: tasks, ...req });}
        await call('ListFiles', { root: { ...tasks, name: '/x' } });
        for (const at of ['one.md', 'feature', 'feature/two.plan.md', '/one.md', 'none.md', '../x.md', '', '/etc/passwd']) {await call('GetFile', { root: tasks, path: at });}
        for (const file of ['README.md', 'src/a.ts', '.vscode/tasks/extra.md']) {await call('GetFile', side => ({ root: tasks, path: path.join(repos[side], file) }));}
        await call('GetFile', side => ({ root: { ...tasks, name: path.join(repos[side], '.vscode', 'tasks') }, path: 'extra.md' }));
        await call('GetFile', { root: { ...tasks, name: '/nowhere' }, path: 'extra.md' });

        const update = (at: string, updateMask: string, more: object = {}) => call('UpdateFile', { root: tasks, path: at, updateMask, ...more });
        const revisions = (await call('GetFile', { root: tasks, path: 'one.md' })).map(got => (got.file as Row).revision);
        await call('UpdateFile', side => ({ root: tasks, path: 'one.md', updateMask: 'content', content: '---\nstatus: in-progress\n---\né\n', baseRevision: revisions[side] }));
        await list();
        for (const [at, mask, more] of [
            ['one.md', 'content', { content: 'stale', baseRevision: '1' }], ['one.md', 'content', { content: 'x', baseRevision: 'x' }], ['one.md', 'content', { binary: true }], ['none.md', 'content', { content: 'x' }], ['../x.md', 'content', {}],
            ['one.md', '', {}], ['one.md', 'order,pinned', {}], ['', 'content', {}],
            ['one.md', 'task.status', { file: { task: { status: 'done' } } }], ['one.md', 'task.status', { file: { task: { status: 'nearly' } } }], ['one.md', 'task.status', {}], ['none.md', 'task.status', { file: { task: { status: 'done' } } }],
            ['a.b.c.md', 'content,task.status', { content: 'both\n', file: { task: { status: 'future' } } }],
            ['one.md', 'name', { file: { name: 'uno' } }], ['uno.md', 'name', {}], ['none.md', 'name', { file: { name: 'x' } }], ['feature', 'name', { file: { name: 'big' } }], ['big/two.plan.md', 'name', { file: { name: 'zwei' } }],
            ['uno.md', 'path', { file: { path: 'big/uno.md' } }], ['big/part', 'path', { file: { path: 'part' } }], ['none.md', 'path', { file: { path: 'big/x.md' } }], ['big/uno.md', 'path', { file: { path: 'nowhere/uno.md' } }],
            ['big/uno.md', 'path', { file: { path: 'uno.md' }, destinationRoot: { kind: 'ROOT_KIND_TASKS', id: OTHER } }], ['a.b.c.md', 'path', { file: { path: 'x' }, destinationRoot: { id: 'no-such-repo' } }], ['a.b.c.md', 'path', { destinationRoot: { id: REPO } }],
            ['big', 'task.archived', { file: { task: { archived: true } } }], ['archive/big', 'task.archived', {}], ['none.md', 'task.archived', { file: { task: { archived: true } } }],
        ] as [string, string, object][]) {
            // A taken name gets a time as its suffix; none is taken here.
            await update(at, mask, more);
            await list();
        }
        await call('SearchFiles', { root: tasks, query: 'x' });
        for (const at of ['a.b.c.md', 'big', 'none.md', '../x', '', '.']) {await call('DeleteFile', { root: tasks, path: at });}
        await list();
        for (const root of [{ ...tasks, id: 'no-such-repo' }, { kind: 'ROOT_KIND_TASKS' }]) {
            for (const [method, req] of [['ListFiles', {}], ['GetFile', { path: 'x.md' }], ['CreateFile', { path: 'x.md' }], ['UpdateFile', { path: 'x.md', updateMask: 'content' }], ['DeleteFile', { path: 'x.md' }], ['DeleteFile', {}]] as [string, object][]) {
                await call(method, { root, ...req });
            }
        }
    }, 120_000);

    it('keeps artifacts the same either way', async () => {
        const GROUP = 'group-artifacts';
        const CHAT = 'artifact-chat';
        const known = recordDocumentId(REPO, 'plan-1');
        for (const front of [node, rust]) {
            const processes = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
            try {
                for (const [id, workspaceId] of [[CHAT, REPO], ['other-chat', GROUP]]) {
                    await processes.addProcess({ id, type: 'chat', status: 'completed', promptPreview: 'x', fullPrompt: 'x', startTime: new Date(), metadata: { type: 'chat', workspaceId } });
                }
            } finally {processes.close();}
            const records = new CanvasStore(front.dataDir);
            const add = (id: string, more: object) => records.createCanvas({ id, workspaceId: REPO, type: 'markdown', title: id, content: `text of ${id}`, editor: 'ai', ...more } as CreateCanvasInput);
            add('plan-1', { processId: CHAT, title: 'Plan é' });
            add('code-1', { type: 'code', language: 'swift' });
            add('svg-1', { type: 'code', language: 'svg' });
            add('image-1', { type: 'image', mimeType: 'image/png', content: 'iVBORw0KGgo=' });
            add('kusto-1', { type: 'kusto', content: '{}', processId: CHAT });
            add('extension-1', { type: 'copilot-extension', content: '{}' });
            add('shared-1', { workspaceId: GROUP, processId: 'other-chat' });
            add('global-1', { workspaceId: VIRTUAL });
            // The same id in two workspaces: the newest is found.
            add('twice-1', { workspaceId: GROUP });
            await new Promise(resolve => setTimeout(resolve, 20));
            add('twice-1', {});
            records.updateCanvas(REPO, 'plan-1', { content: 'second', title: 'Plan two', editor: 'user' });
        }
        /** Ids made by each server, which end in a random part. */
        const made: [string, string][] = [];
        const mask = (text: string, side: number) => made.reduce((all, ids, at) => all.replaceAll(ids[side], `MADE${at}`), text);
        const root = { kind: 'ROOT_KIND_ARTIFACTS', id: REPO };
        const none = () => path.join(base, 'none');
        const call = (method: string, request: object | ((side: number) => object)) => same(none, method, request, mask);
        for (const at of [{ id: REPO }, { id: GROUP }, {}, { name: CHAT }, { id: REPO, name: CHAT }, { name: 'other-chat' }, { name: 'no-chat' }, { id: 'no-such-repo' }]) {
            for (const canvases of [false, true]) {await call('ListFiles', { root: { kind: root.kind, ...at }, canvases });}
        }
        const ids = [known, recordDocumentId(REPO, 'kusto-1'), recordDocumentId(REPO, 'extension-1'), recordDocumentId(REPO, 'gone'), recordDocumentId(REPO, 'a/b'), recordDocumentId('no-such-repo', 'plan-1'), 'plan-1', 'twice-1', 'global-1', 'gone', '../x', 'eA', ''];
        for (const at of ids) {
            for (const name of ['', CHAT, 'other-chat']) {
                const on = { root: { ...root, id: '', name }, path: at };
                await call('ListFiles', { ...on, versions: true });
                for (const revision of ['', '1', '2', '01', '9', 'x']) {await call('GetFile', { ...on, revision });}
            }
        }
        for (const [at, updateMask, more] of [
            [known, 'content', { content: 'third é😀' }], [known, 'name', { file: { name: 'Renamed' } }], [known, 'content,name', { content: 'both', file: { name: '' } }], [known, 'content', { content: 'x', baseRevision: '1' }],
            [known, 'content', { content: 'now', baseRevision: '5' }], [known, 'content', { content: 'any', baseRevision: 'x' }], [known, '', {}], [known, 'pinned,content', {}], ['plan-1', 'content', {}], ['', 'content', {}],
            [recordDocumentId(REPO, 'image-1'), 'content', { content: 'x' }], [recordDocumentId(REPO, 'image-1'), 'name', { file: { name: 'Picture' } }], [recordDocumentId(REPO, 'extension-1'), 'name', { file: { name: 'x' } }],
            [recordDocumentId(REPO, 'gone'), 'content', {}], [recordDocumentId(REPO, 'a/b'), 'content', {}], [recordDocumentId(REPO, 'code-1'), 'content', { content: 'let x = 1' }],
        ] as [string, string, object][]) {
            await call('UpdateFile', { root, path: at, updateMask, ...more });
            await call('GetFile', { root, path: known });
        }
        await call('ListFiles', { root, path: known, versions: true });
        const createIn = async (at: object, more: object) => {
            const urls = [node.url, rust.url];
            const answers = await Promise.all(urls.map(url => post(url, 'CreateFile', json, JSON.stringify({ root: { kind: root.kind, ...at }, ...more }))));
            const files = answers.map(got => (JSON.parse(got.body.toString()) as { file: Row }).file);
            made.push([files[0].path!, files[1].path!]);
            const plain = (side: number) => mask(answers[side].body.toString(), side).replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, '"TIME"');
            expect(plain(1)).toBe(plain(0));
            await call('GetFile', side => ({ root, path: files[side].path }));
        };
        await createIn({ id: REPO }, { name: '  New one ', content: '# New' });
        await createIn({ name: CHAT }, { format: 'markdown' });
        await createIn({}, {});
        await createIn({ name: CHAT }, { format: 'kusto', name: 'Q', content: '{}' });
        await createIn({ id: REPO }, { format: 'kusto' });
        await call('CreateFile', { root, format: 'html' });
        await call('CreateFile', { root: { ...root, id: '', name: 'no-chat' }, content: 'x' });
        await call('ListFiles', { root: { ...root, id: '', name: CHAT } });
        await call('DeleteFile', { root, path: known });
        await call('SearchFiles', { root, query: 'x' });
    }, 120_000);

    it('sends files by address', async () => {
        const OWNER = 'ws-rust-front-raw-artifacts';
        const projects: string[] = [];
        for (const [side, front] of [node, rust].entries()) {
            const write = (file: string, content: string | Buffer) => {
                fs.mkdirSync(path.dirname(file), { recursive: true });
                fs.writeFileSync(file, content);
            };
            const inRepo = (file: string, content: string | Buffer) => write(path.join(repos[side], 'raw', file), content);
            inRepo('dot.PNG', Buffer.from('iVBORw0KGgo=', 'base64'));
            inRepo('a.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
            inRepo('doc.pdf', '%PDF');
            inRepo('none.bmp', '');
            inRepo('long.bin', Buffer.alloc(300_001, 'abc'));
            inRepo('page.html', '<p>é</p>');
            inRepo('long.htm', Buffer.alloc(4 * 1024 * 1024 + 1, 'x'));
            inRepo('dir.png/x', '');
            inRepo(`it's (é😀)* a.txt`, 'named');
            write(path.join(base, String(side), 'out.pdf'), '%PDF');
            write(path.join(base, String(side), 'out.png'), 'out');
            write(path.join(front.dataDir, 'repos', REPO, 'notes', '.attachments', 'raw.svg'), '<svg/>');
            write(path.join(front.dataDir, 'repos', REPO, 'notes', '.attachments', 'raw.pdf'), '%PDF');
            write(path.join(front.dataDir, 'repos', REPO, 'notes', '.attachments', 'raw.unknown'), 'x');
            const client = createCocClient(ProjectService, createCocTransport({ baseUrl: front.url }));
            const id = (await client.createProject({ name: 'Raw' })).project!.id;
            projects.push(id);
            for (const [name, content] of [['docs/é b.md', '# B'], ['page.html', '<script>1</script>'], ['x.svg', '<svg/>'], ['x.bin', 'bin']]) {
                write(path.join(front.dataDir, 'repos', id, 'files', name), content);
            }
            const records = new CanvasStore(front.dataDir);
            const add = (artifact: string, more: object) => records.createCanvas({ id: artifact, workspaceId: OWNER, type: 'markdown', title: artifact, content: `é of ${artifact}`, editor: 'ai', ...more } as CreateCanvasInput);
            add('raw-text', {});
            add('raw-code', { type: 'code', language: 'swift' });
            add('raw-svg', { type: 'code', language: 'svg', content: '<svg/>' });
            add('raw-html', { type: 'html', content: '<script>1</script>' });
            add('raw-image', { type: 'image', mimeType: 'image/png', content: 'iVBORw0KGgo=' });
            add('raw-large', { type: 'image', mimeType: 'image/jpeg', content: Buffer.alloc(2 * 1024 * 1024 + 3).toString('base64') });
            add('raw-canvas', { type: 'copilot-extension', content: '{}' });
        }
        expect(projects[0]).toBe(projects[1]);

        const HEADERS = ['content-type', 'content-length', 'content-disposition', 'content-security-policy', 'x-content-type-options', 'cache-control', 'referrer-policy', 'etag', 'access-control-allow-origin'];
        const sent = async (query: string, headers: Record<string, string> = {}): Promise<Response> => {
            const res = await fetch(`${rust.url}/api/raw?${query}`, { headers });
            const body = Buffer.from(await res.clone().arrayBuffer());
            const told = HEADERS.flatMap(name => res.headers.has(name) ? [`${name}: ${name === 'content-length' && res.status !== 200 ? '' : res.headers.get(name)}`] : []);
            keep(query, res.status, `${told.join(', ')} | ${body.toString(res.status === 200 ? 'base64' : 'utf8')}`);
            return res;
        };
        const query = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

        const names = ['raw/dot.PNG', '/raw/dot.PNG', 'raw/a.svg', 'raw/doc.pdf', 'raw/none.bmp', 'raw/dir.png', 'raw/long.bin', 'raw/page.html', 'raw/page.html?x#y', 'raw/long.htm', `raw/it's (é😀)* a.txt`, 'raw/none.png', 'raw/none.html', 'raw/dot.PNG/x.png', 'raw', '../out.pdf', '../out.png', 'a\0.png', ''];
        for (const more of [{}, { download: '1' }, { download: '0' }, { as: 'html' }, { download: '1', as: 'html' }]) {
            for (const at of names) {await sent(query({ root: 'repo', id: REPO, ...more, path: at }));}
            for (const at of ['out.pdf', 'out.png']) {await sent(query({ root: 'repo', id: REPO, ...more, path: path.join(base, '1', at) }));}
            for (const at of ['src/in-box.ts', 'one/src/in-box.ts']) {await sent(query({ root: 'repo', id: SANDBOX, ...more, path: at }));}
            for (const id of ['no-such-repo', '']) {await sent(query({ root: 'repo', id, ...more, path: 'raw/dot.PNG' }));}
            for (const at of ['docs/é b.md', 'page.html', 'x.svg', 'x.bin', 'docs', 'none', '../group.json', '/etc/passwd', '']) {await sent(query({ root: 'project-files', id: projects[0], ...more, path: at }));}
            await sent(query({ root: 'project-files', id: 'group-none', ...more, path: 'x.bin' }));
            for (const name of ['raw-text', 'raw-code', 'raw-svg', 'raw-html', 'raw-image', 'raw-large', 'raw-canvas', 'none', '../x', '']) {await sent(query({ root: 'artifact', id: OWNER, name, ...more }));}
        }
        for (const at of ['.attachments/raw.svg', '.attachments/raw.pdf', '.attachments/raw.unknown', '.attachments/none.png', '.attachments', 'x.png', '../x.png', '/etc/passwd', '']) {
            for (const name of ['', 'default', 'nowhere']) {await sent(query({ root: 'notes', id: REPO, name, path: at }));}
            await sent(query({ root: 'notes', id: 'no-such-repo', path: at }));
        }
        for (const other of ['', 'root=', 'root=nope&id=x', 'root=%22%3Cb%3E', `root=repo&root=notes&id=${REPO}&path=raw%2Fdot.PNG&path=x`, `root=repo&id=${REPO}`, `root=repo&id=${REPO}&path=raw%2Fit's+(%C3%A9%F0%9F%98%80)*+a.txt&download=1`]) {await sent(other);}

        const thumb = (name: string) => query({ root: 'artifact', id: OWNER, name, thumb: '1' });
        for (const name of ['raw-image', 'raw-large', 'raw-text', 'none']) {await sent(thumb(name));}
        const etag = (await sent(thumb('raw-image'))).headers.get('etag')!;
        expect((await sent(thumb('raw-image'), { 'if-none-match': etag })).status).toBe(304);
        expect((await sent(thumb('raw-image'), { 'if-none-match': '"r0"' })).status).toBe(200);
        await sent(query({ root: 'repo', id: REPO, path: 'raw/dot.PNG' }), { origin: 'http://localhost:5173' });
        expect(rust.log()).toContain('first answer here: GET /api/raw');
        for (const repo of repos) {fs.rmSync(path.join(repo, 'raw'), { recursive: true });} // the other tests read every file
    }, 120_000);

    it('runs Kusto canvases the same either way', async () => {
        const CHAT = 'kusto-chat';
        for (const front of [node, rust]) {
            const processes = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
            try {
                await processes.addProcess({ id: CHAT, type: 'chat', status: 'completed', promptPreview: 'x', fullPrompt: 'x', startTime: new Date(), metadata: { type: 'chat', workspaceId: REPO } });
            } finally {processes.close();}
            const records = new CanvasStore(front.dataDir);
            const stored = JSON.stringify({ query: 'mock: {"columns":[{"name":"a","type":"dynamic"},{"type":"real"}],"rows":[[{"b":1},2.5],["é"]]}', clusterUrl: 'https://c.kusto.windows.net', database: 'D', chartConfig: { type: 'bar', x: 'a' } });
            const add = (id: string, more: object) => records.createCanvas({ id, workspaceId: REPO, type: 'kusto', title: id, content: stored, processId: CHAT, editor: 'ai', ...more } as CreateCanvasInput);
            add('run-1', {});
            add('run-empty', { content: '' });
            add('run-alone', { processId: undefined });
            add('run-gone', { processId: 'no-chat' });
            add('run-text', { type: 'markdown' });
        }
        const plain = (text: string) => text.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'TIME');
        const run = async (request: object) => {
            const [fromNode, fromRust] = await Promise.all([node.url, rust.url].map(url => post(url, 'RunCanvas', json, JSON.stringify(request))));
            expect({ status: fromRust.status, body: plain(fromRust.body.toString()) }, JSON.stringify(request)).toEqual({ status: fromNode.status, body: plain(fromNode.body.toString()) });
            keep(JSON.stringify(request), fromRust.status, fromRust.body.toString());
            return JSON.parse(fromRust.body.toString()) as { content?: string; message?: string };
        };
        const artifacts = { kind: 'ROOT_KIND_ARTIFACTS' };
        const at = (id: string) => ({ root: artifacts, path: recordDocumentId(REPO, id) });
        const ran = await run({ ...at('run-1'), kusto: {} });
        expect(JSON.parse(ran.content!)).toMatchObject({ rows: [['{"b":1}', 2.5], ['é', null]], lastRun: { status: 'success', rowCount: 2 } });
        const big = await run({ ...at('run-1'), kusto: { query: 'mock: big' } });
        expect(JSON.parse(big.content!)).toMatchObject({ truncated: true, lastRun: { rowCount: 10_050 } });
        for (const kusto of [
            { query: 'mock: error: no luck' }, { query: ' .drop table T' }, { query: '' }, { database: 'E' },
            // Refused before anything is sent.
            { query: 'T', clusterUrl: 'https://example.com' }, { clusterUrl: 'nowhere' },
        ]) {await run({ ...at('run-1'), kusto });}
        await run({ ...at('run-empty'), kusto: {} });
        for (const id of ['run-alone', 'run-gone']) {expect((await run({ ...at(id), kusto: {} })).message).toContain('owner chat is unavailable');}
        for (const request of [{ ...at('run-text'), kusto: {} }, { ...at('no-canvas'), kusto: {} }, { root: artifacts, path: 'x', kusto: {} }, { root: artifacts, kusto: {} }, at('run-1'), { ...at('run-1'), root, kusto: {} }, { kusto: {} }, {}]) {await run(request);}
        for (const id of ['run-1', 'run-gone']) {await compareRecord(id);}

        for (const front of [node, rust]) {
            const off = { scope: { kind: 'SETTING_SCOPE_KIND_SERVER' }, values: { 'kusto.enabled': false } };
            const saved = await fetch(`${front.url}/rpc/coc.v1.SettingService/UpdateSettings`, { method: 'POST', headers: json, body: JSON.stringify(off) });
            expect(saved.status, await saved.text()).toBe(200);
        }
        expect((await run({ ...at('run-1'), kusto: {} })).message).toBe('Kusto is turned off');
        await run({ root: artifacts, path: recordDocumentId(REPO, 'run-text'), kusto: {} });

        async function compareRecord(id: string) {
            const [n, r] = [node, rust].map(front => plain(JSON.stringify(new CanvasStore(front.dataDir).listVersions(REPO, id))));
            expect(r).toBe(n);
        }
    }, 120_000);
});
