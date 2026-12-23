/**
 * FileService's writes, text search and notes roots must be the same whoever
 * answers them. Two fronts get the same raw HTTP requests, each over its own
 * copy of one repo: one leaves FileService to Node, the other answers it
 * itself (COC_SERVICE_OWNER_FILE_SERVICE=server, with the settings files its
 * own). After each request the answers must match byte for byte (a 5xx by
 * its code, with Rust's message naming what failed), and so must the files.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { create, toBinary } from '@bufbuild/protobuf';
import { CreateFileRequestSchema, ProjectService, RootKind, SearchFilesRequestSchema, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

const REPO = 'ws-rust-front-file-writes';
const VIRTUAL = 'global-workspace-00';
const root = { kind: 'ROOT_KIND_REPO', id: REPO };
const json = { 'content-type': 'application/json' };
const proto = { 'content-type': 'application/proto' };

interface Answer { status: number; type?: string; body: Buffer }

function post(baseUrl: string, method: string, headers: Record<string, string>, body: Buffer | string): Promise<Answer> {
    const url = new URL(`/rpc/coc.v1.FileService/${method}`, baseUrl);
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
    let node: RustFront;
    let rust: RustFront;
    let base: string;
    const repos: string[] = [];
    beforeAll(async () => {
        base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-file-writes-')));
        [node, rust] = await Promise.all([
            startRustFront('127.0.0.1', { COC_SERVICE_OWNER_FILE_SERVICE: 'node' }),
            startRustFront('127.0.0.1', { COC_SERVICE_OWNER_FILE_SERVICE: 'server', COC_STORE_OWNER_SETTINGS: 'server' }),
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

    /** One request to both fronts, in turn so the trees can be compared after it; answers Rust's. */
    const compare = async (method: string, request: object | Buffer, headers: Record<string, string> = json): Promise<Answer> => {
        const body = Buffer.isBuffer(request) ? request : JSON.stringify(request);
        const name = `${method} ${Buffer.isBuffer(request) ? '(proto)' : body}`;
        const fromNode = await post(node.url, method, headers, body);
        const fromRust = await post(rust.url, method, headers, body);
        if (fromNode.status >= 500) {
            const [n, r] = [fromNode, fromRust].map(a => JSON.parse(a.body.toString()) as { code: string; message: string });
            expect({ name, status: fromRust.status, code: r.code }).toEqual({ name, status: fromNode.status, code: n.code });
            // Node's own words, or Rust's naming what failed.
            if (r.message !== n.message) {expect(r.message, name).toMatch(/failed/);}
        } else {
            const shown = (a: Answer) => ({ name, status: a.status, type: a.type, body: a.body.toString(headers === proto && a.status === 200 ? 'base64' : 'utf8') });
            expect(shown(fromRust)).toEqual(shown(fromNode));
        }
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

    it('creates, writes and deletes repo files like the Node server', async () => {
        // Warm Node's file index first: a write must still show in a name search at once.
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
            { root, path: path.join(base, 'abs.txt'), content: 'x' },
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

    it('searches text like the Node server', async () => {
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
        // differs from run to run in either server: compare its size, and that each row is a real hit.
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

    it('replaces text like the Node server', async () => {
        const target = (line: number, text: string, start: number, end: number) => ({ line, text, startColumn: start, endColumn: end });
        for (const req of [
            { root, query: 'foo', replacement: 'baz', files: [{ path: 'src/a.ts', targets: [target(1, 'export const foo = 1;', 13, 16), target(2, 'const food = foo + 2;', 13, 16)] }] },
            { root, query: 'foo', replacement: 'BAR', preserveCase: true, files: [{ path: 'README.md', targets: [target(2, 'foo bar FOO', 8, 11)] }] },
            { root, query: 'f(o+)', replacement: '$1x', regex: true, files: [{ path: 'crlf.txt', targets: [target(1, 'one foo', 4, 7)] }] },
            { root, query: 'foo', replacement: 'x', files: [{ path: 'src/deep/b.ts', targets: [target(1, 'changed', 0, 3)] }, { path: 'gone.ts', targets: [target(1, 'foo', 0, 3)] }, { path: 'bin.dat', targets: [target(1, 'foo', 0, 3)] }, { path: 'huge.txt', targets: [target(1, 'foo', 0, 3)] }, { path: 'src', targets: [target(1, 'foo', 0, 3)] }] },
            { root, query: '(', regex: true, replacement: 'x', files: [{ path: 'README.md', targets: [target(1, '(', 0, 1)] }] },
            { root, query: 'a\nb', files: [{ path: 'README.md', targets: [target(1, 'a', 0, 1)] }] },
            { root, query: '', files: [] }, { root, query: 'foo', files: [{ path: '', targets: [] }] }, { root, query: 'foo', files: [{ path: 'x', targets: [] }] },
            { root, query: 'foo', files: [{ path: '../x', targets: [target(1, 'foo', 0, 3)] }] }, { root, query: 'foo', files: [{ path: 'x', targets: [target(0, 'foo', 0, 3)] }] },
            { root, query: 'foo', files: [{ path: '/etc/passwd', targets: [target(1, 'foo', 0, 3)] }] },
            { root, query: 'foo', files: [] },
            { root: { kind: 'ROOT_KIND_REPO', id: 'no-such-repo' }, query: 'foo', files: [] }, { root: { kind: 'ROOT_KIND_REPO' }, query: 'foo' },
            { root: { kind: 'ROOT_KIND_NOTES', id: REPO }, query: 'foo' }, { query: 'foo' },
        ]) {await compare('ReplaceText', req);}
    }, 120_000);

    it('keeps the notes roots like the Node server', async () => {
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
});
