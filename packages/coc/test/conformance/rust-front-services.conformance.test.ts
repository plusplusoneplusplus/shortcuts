/**
 * Methods the Rust front answers itself when their service is switched to it
 * (COC_SERVICE_OWNER_<SERVICE>=server, see packages/coc-native/rust/server
 * src/services.rs) must answer byte for byte like the Node server. Two fronts
 * get the same raw HTTP requests: one with every service left to Node (so the
 * answer is Node's, through the same proxy) and one with the switch on.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gunzipSync } from 'zlib';
import { toBinary, create, type MessageInitShape } from '@bufbuild/protobuf';
import {
    CheckClaudeProxyRequestSchema, GetFileRequestSchema, GetWorkItemRequestSchema, ListFilesRequestSchema, ListWorkItemsRequestSchema, ProjectService, RootKind, createCocClient, createCocTransport,
} from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

const CHECK = '/rpc/coc.v1.SettingService/CheckClaudeProxy';
/** Headers whose values must match; Date and connection headers may not. */
const COMPARED = [
    'content-type', 'content-encoding', 'cache-control', 'vary',
    'access-control-allow-origin', 'access-control-allow-credentials',
    'access-control-allow-methods', 'access-control-allow-headers',
];

interface Answer { status: number; headers: Record<string, string | undefined>; body: string }

function post(baseUrl: string, path: string, headers: Record<string, string>, body: Buffer | string): Promise<Answer> {
    const url = new URL(path, baseUrl);
    return new Promise((resolve, reject) => {
        const req = http.request(url, { method: 'POST', headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) } }, res => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
                const body = Buffer.concat(chunks);
                resolve({
                    status: res.statusCode ?? 0,
                    headers: Object.fromEntries(COMPARED.map(name => [name, res.headers[name] as string | undefined])),
                    // The two zlibs may pack the same bytes differently.
                    body: (res.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body).toString('base64'),
                });
            });
        });
        // Name the request that hangs, which a test timeout can't.
        req.setTimeout(20_000, () => req.destroy(new Error(`no answer within 20s from ${url.href} to ${Buffer.from(body).toString().slice(0, 300)}`)));
        req.on('error', reject);
        req.end(body);
    });
}

/** A stand-in Claude proxy: /health answers 200, /moved/health 302, /broken/health 500. */
async function fakeProxy(): Promise<{ url: string; close(): Promise<void> }> {
    const server = http.createServer((req, res) => {
        if (req.url === '/health') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{"ok":true}');
        } else if (req.url === '/moved/health') {
            res.writeHead(302, { location: '/health' });
            res.end();
        } else {
            res.writeHead(500);
            res.end('no');
        }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}`, close: () => new Promise(resolve => server.close(() => resolve())) };
}

describe.skipIf(why !== undefined)(`Rust front services${why ? ` [skipped: ${why}]` : ''}`, () => {
    let node: RustFront;
    let rust: RustFront;
    let proxy: Awaited<ReturnType<typeof fakeProxy>>;
    beforeAll(async () => {
        [node, rust, proxy] = await Promise.all([
            startRustFront('127.0.0.1', { COC_SERVICE_OWNER_SETTING_SERVICE: 'node', COC_SERVICE_OWNER_FILE_SERVICE: 'node', COC_SERVICE_OWNER_WORK_ITEM_SERVICE: 'node' }),
            startRustFront('127.0.0.1', { COC_SERVICE_OWNER_SETTING_SERVICE: 'server', COC_SERVICE_OWNER_FILE_SERVICE: 'server', COC_SERVICE_OWNER_WORK_ITEM_SERVICE: 'server' }),
            fakeProxy(),
        ]);
    }, 120_000);
    afterAll(async () => {
        await Promise.all([node?.close(), rust?.close(), proxy?.close()]);
    });

    const json = { 'content-type': 'application/json' };
    const binary = { 'content-type': 'application/proto' };
    const proto = (baseUrl: string) => Buffer.from(toBinary(CheckClaudeProxyRequestSchema, create(CheckClaudeProxyRequestSchema, { baseUrl })));
    const cases = (): Array<[string, Record<string, string>, Buffer | string]> => [
        ['no address', json, '{}'],
        ['null address', json, '{"baseUrl":null}'],
        ['refused scheme', json, '{"baseUrl":"ftp://example.com"}'],
        ['http off this machine', json, '{"baseUrl":"http://example.com"}'],
        ['proto name', json, `{"base_url":"${proxy.url}","unknown":1}`],
        ['healthy proxy', json, `{"baseUrl":"${proxy.url}"}`],
        ['trailing slashes', json, `{"baseUrl":"${proxy.url}//"}`],
        ['redirect', json, `{"baseUrl":"${proxy.url}/moved"}`],
        ['server error', json, `{"baseUrl":"${proxy.url}/broken"}`],
        ['nothing listening', json, '{"baseUrl":"http://127.0.0.1:1"}'],
        ['port out of range', json, '{"baseUrl":"https://localhost:99999"}'],
        ['charset', { 'content-type': 'application/json; charset=utf-8' }, '{}'],
        ['loopback origin', { ...json, origin: 'http://localhost:4000' }, '{}'],
        ['other origin', { ...json, origin: 'http://192.0.2.1:4000' }, '{}'],
        ['wrong field type', json, '{"baseUrl":5}'],
        ['not an object', json, '[]'],
        ['not JSON', json, 'nope'],
        ['proto empty', binary, Buffer.alloc(0)],
        ['proto healthy', binary, proto(proxy.url)],
        ['proto refused', binary, proto('http://example.com')],
        ['proto undecodable', binary, Buffer.from([0x0a, 0x02, 0xff, 0xfe])],
    ];

    it('answers CheckClaudeProxy like the Node server', async () => {
        for (const [name, headers, body] of cases()) {
            const [fromNode, fromRust] = await Promise.all([post(node.url, CHECK, headers, body), post(rust.url, CHECK, headers, body)]);
            expect({ name, ...fromRust }).toEqual({ name, ...fromNode });
        }
    }, 60_000);

    it('reads the My Work lists like the Node server', async () => {
        const LIST = '/rpc/coc.v1.WorkItemService/ListWorkItems';
        const GET = '/rpc/coc.v1.WorkItemService/GetWorkItem';
        const compare = async (name: string, method: string, headers: Record<string, string>, body: Buffer | string): Promise<Answer> => {
            const [fromNode, fromRust] = await Promise.all([post(node.url, method, headers, body), post(rust.url, method, headers, body)]);
            expect({ name, ...fromRust }).toEqual({ name, ...fromNode });
            return fromRust;
        };
        const repoId = 'my_work';
        const write = (actionItems: string, followUps: string) => {
            for (const front of [node, rust]) {
                const notes = path.join(front.dataDir, 'repos', repoId, 'notes');
                fs.mkdirSync(notes, { recursive: true });
                fs.writeFileSync(path.join(notes, 'Action Items.md'), actionItems);
                fs.writeFileSync(path.join(notes, 'Follow Ups.md'), followUps);
            }
        };
        const list = (req: object) => compare(`list ${JSON.stringify(req)}`, LIST, json, JSON.stringify({ repoId, ...req }));
        const get = (id: string) => compare(`get ${id}`, GET, json, JSON.stringify({ repoId, id }));

        write('', '');
        await list({});
        await get('');
        write([
            '# Action Items', '- [ ] No date', '## Synced Aug 12', '- [ ] Ship the slice @due(2026-08-19) #contoso #two [↗](https://x.test/t?a=1&b=2)', '- [x] Écrire "le" parser 🎉 <b>',
            '- [ ] Same', '- [ ] Same', '## Synced Dec 31, 2025', '  - [X] Indented\u2028', '## Synced 2026-02-31', '- [ ] Rolled over', '## Synced Smarch 3', '- [ ] Kept', '- [ ]  ', '## Archive', '- [x] Archived',
        ].join('\n'), '# Follow Ups\r\n## Sarah\r\n- [ ] API timeline #x\r\n### Bob B.\r\n- [x] Review\r\n## Synced Jan 2\r\n- [ ] Nobody\r\n');
        for (const req of [
            {}, { repoId: '' }, { repoId: 'other' }, { repoId: 'a"b' }, { statuses: ['WORK_ITEM_STATUS_DONE'] }, { statuses: ['WORK_ITEM_STATUS_CREATED', 'WORK_ITEM_STATUS_DONE'] },
            { statuses: [0] }, { statuses: [8] }, { query: ' SAME ' }, { query: 'écrire' }, { query: '\ufeffship' }, { query: '\u0085ship' }, { query: 'nothing' }, { query: 'contoso' },
            { pageSize: 2 }, { pageSize: 2, pageToken: '2' }, { pageSize: 2, pageToken: '99' }, { pageSize: 5000 }, { pageSize: -1 }, { pageToken: 'x' }, { pageToken: '-1' }, { pageToken: '007' }, { pageSize: 'x' },
        ]) {await list(req);}
        const all = JSON.parse(Buffer.from((await list({})).body, 'base64').toString()) as { workItems: Array<{ id: string; title: string }>; total: number };
        // 13 checkbox lines less the archived one and the one that ends in U+2028, which the parser's `.` never matches.
        expect(all.total).toBe(11);
        for (const { id } of all.workItems) {await get(id);}
        for (const id of ['', 'missing', 'a"b']) {await get(id);}
        const proto = { list: (init: MessageInitShape<typeof ListWorkItemsRequestSchema>) => Buffer.from(toBinary(ListWorkItemsRequestSchema, create(ListWorkItemsRequestSchema, init))) };
        await compare('proto list', LIST, binary, proto.list({ repoId }));
        await compare('proto page', LIST, binary, proto.list({ repoId, statuses: [1], pageSize: 3 }));
        await compare('proto elsewhere', LIST, binary, proto.list({ repoId: 'x' }));
        await compare('proto get', GET, binary, Buffer.from(toBinary(GetWorkItemRequestSchema, create(GetWorkItemRequestSchema, { repoId, id: all.workItems[0].id }))));
        write(Array.from({ length: 450 }, (_, n) => `- [ ] Item ${n}`).join('\n'), '');
        for (const req of [{}, { pageToken: '200' }, { pageToken: '400' }, { pageToken: '450' }]) {await list(req);}
    }, 60_000);

    describe('FileService reads', () => {
        const REPO = 'ws-rust-front-files';
        const LIST = '/rpc/coc.v1.FileService/ListFiles';
        const GET = '/rpc/coc.v1.FileService/GetFile';
        let base: string;
        let outside: string;

        beforeAll(async () => {
            base = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-files-'));
            const repo = path.join(base, 'repo');
            outside = path.join(base, 'outside');
            const write = (file: string, content: string | Buffer) => {
                fs.mkdirSync(path.dirname(file), { recursive: true });
                fs.writeFileSync(file, content);
            };
            write(path.join(outside, 'secret.txt'), 'outside the repo');
            write(path.join(outside, '.hidden', 'x'), '');
            fs.mkdirSync(path.join(outside, 'checkout', '.git'), { recursive: true });
            write(path.join(repo, '.gitignore'), 'ignored/\n*.log\n');
            write(path.join(repo, 'README.md'), '# Title\n"quoted" \u2028 \u0001 é 🎉\n');
            write(path.join(repo, 'empty.txt'), '');
            write(path.join(repo, 'bom.txt'), '\ufeffbom');
            write(path.join(repo, 'latin1.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
            write(path.join(repo, 'image.png'), Buffer.from([0x89, 0x50, 0, 1, 2]));
            write(path.join(repo, 'big.txt'), 'line of text\n'.repeat(5000));
            write(path.join(repo, 'huge.bin'), Buffer.alloc(1024 * 1024 + 1));
            write(path.join(repo, 'not found', 'plain.txt'), 'x');
            write(path.join(repo, 'src', 'b.ts'), 'export {};\n');
            write(path.join(repo, 'src', 'Äpfel.ts'), '');
            write(path.join(repo, 'src', 'a', 'deep', 'deeper', 'deepest', 'f.txt'), 'deep');
            write(path.join(repo, 'src', 'out.log'), 'log');
            write(path.join(repo, 'ignored', 'x.txt'), 'x');
            for (let n = 0; n < 60; n++) {write(path.join(repo, 'many', `file-${n}.txt`), String(n));}
            fs.mkdirSync(path.join(repo, '.git'));
            // Folder links need no privilege on Windows as junctions; file links do.
            fs.symlinkSync(outside, path.join(repo, 'link-out'), 'junction');
            fs.symlinkSync(path.join(repo, 'src'), path.join(repo, 'link-in'), 'junction');
            if (process.platform !== 'win32') {
                fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(repo, 'link-file'));
                fs.symlinkSync(path.join(base, 'nowhere'), path.join(repo, 'link-broken'));
            }
            for (const front of [node, rust]) {
                const projects = createCocClient(ProjectService, createCocTransport({ baseUrl: front.url }));
                await projects.createRepo({ rootPath: repo, name: 'files', id: REPO });
            }
        }, 60_000);
        afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

        const compare = async (name: string, method: string, headers: Record<string, string>, body: Buffer | string): Promise<Answer> => {
            const [fromNode, fromRust] = await Promise.all([post(node.url, method, headers, body), post(rust.url, method, headers, body)]);
            expect({ name, ...fromRust }).toEqual({ name, ...fromNode });
            return fromRust;
        };
        const root = { kind: 'ROOT_KIND_REPO', id: REPO };
        const text = (answer: Answer) => Buffer.from(answer.body, 'base64').toString();

        it('lists and reads a repo like the Node server', async () => {
            const lists: Record<string, unknown>[] = [
                {}, { path: '.' }, { path: '/' }, { depth: 1 }, { depth: 3 }, { depth: 99, showIgnored: true }, { depth: -2 }, { showIgnored: true },
                { path: 'src' }, { path: '/src/' }, { path: './src' }, { path: 'src', depth: 2 }, { path: 'many' }, { path: 'link-in' }, { path: 'link-out' },
                { path: 'missing' }, { path: 'README.md' }, { path: 'not found/plain.txt' },
                { recursive: true }, { recursive: true, path: 'src' }, { recursive: true, path: 'src', showIgnored: true }, { recursive: true, path: './src/a' },
                { recursive: true, path: 'link-in' }, { recursive: true, path: 'link-out' }, { recursive: true, path: 'missing' }, { recursive: true, path: 'README.md' },
                { recursive: true, path: '\\src' }, { path: '\\src' },
                { noteChats: true }, { canvases: true }, { depth: '2' }, { depth: 1.5 }, { showIgnored: 'yes' }, { path: 'a', unknown: [1] },
            ];
            for (const req of lists) {await compare(`list ${JSON.stringify(req)}`, LIST, json, JSON.stringify({ root, ...req }));}
            const files = [
                'README.md', '/README.md', './README.md', 'src//b.ts', 'src/', 'empty.txt', 'bom.txt', 'latin1.txt', 'image.png', 'big.txt', 'huge.bin', 'ignored/x.txt',
                'link-in/b.ts', 'link-out/secret.txt', 'link-file', 'link-broken', 'missing.txt', 'path traversal', 'not found/none', 'README.md/x', 'src\\b.ts', '', '/', '.', 'a\u0000b',
            ];
            for (const file of files) {await compare(`get ${file}`, GET, json, JSON.stringify({ root, path: file }));}
            for (const extra of [{ view: 'FILE_VIEW_STAT' }, { view: 'NOPE' }, { lines: 3 }, { revision: '1' }]) {
                await compare(`get ${JSON.stringify(extra)}`, GET, json, JSON.stringify({ root, path: 'README.md', ...extra }));
            }
            // The answers above are compared, not asserted; these pin that the reads worked.
            expect(JSON.parse(text(await compare('content', GET, json, JSON.stringify({ root, path: 'src/b.ts' }))))).toEqual({
                file: { path: 'src/b.ts', name: 'b.ts', size: '11' }, content: 'export {};\n', mimeType: 'application/typescript',
            });
        }, 60_000);

        it('refuses the same paths', async () => {
            const paths = [
                '..', '../outside/secret.txt', 'src/../../outside/secret.txt', '/../outside', 'src/..', '..\\outside\\secret.txt', 'src\\..\\..\\outside', '.../x', '..a',
                path.join(outside, 'secret.txt'), '/etc/passwd', '//etc/passwd', 'C:\\Windows\\win.ini', 'C:/Windows/win.ini', 'c:win.ini', 'D:\\', '\\\\localhost\\C$\\Windows',
                '//localhost/C$/Windows', '\\\\?\\C:\\Windows', '\\\\.\\C:', 'x/C:/Windows/win.ini', './C:/Windows/win.ini', 'src\\C:\\Windows', '%2e%2e/outside', '~', '~/x',
            ];
            for (const p of paths) {
                const read = await compare(`get ${p}`, GET, json, JSON.stringify({ root, path: p }));
                expect(read.status, p).not.toBe(200);
                await compare(`list ${p}`, LIST, json, JSON.stringify({ root, path: p }));
                await compare(`walk ${p}`, LIST, json, JSON.stringify({ root, path: p, recursive: true }));
            }
            for (const other of [undefined, {}, { kind: 1 }, { kind: 1, id: 'nope' }, { kind: 'ROOT_KIND_SERVER', id: REPO }, { kind: 6, id: REPO }, { kind: 99, id: REPO }, { kind: 'x' }]) {
                await compare(`get root ${JSON.stringify(other)}`, GET, json, JSON.stringify({ root: other, path: 'README.md' }));
                if (other?.kind !== 'ROOT_KIND_SERVER') {await compare(`list root ${JSON.stringify(other)}`, LIST, json, JSON.stringify({ root: other }));}
            }
        }, 60_000);

        it('answers in proto, and compressed when asked to', async () => {
            const repoRoot = { kind: RootKind.REPO, id: REPO };
            const list = (init: MessageInitShape<typeof ListFilesRequestSchema>) => Buffer.from(toBinary(ListFilesRequestSchema, create(ListFilesRequestSchema, init)));
            const get = (file: string) => Buffer.from(toBinary(GetFileRequestSchema, create(GetFileRequestSchema, { root: repoRoot, path: file })));
            await compare('proto list', LIST, binary, list({ root: repoRoot, depth: 3, showIgnored: true }));
            await compare('proto walk', LIST, binary, list({ root: repoRoot, path: 'src', recursive: true }));
            await compare('proto picker', LIST, binary, list({ root: { kind: RootKind.SERVER }, path: outside, showHidden: true }));
            for (const file of ['README.md', 'image.png', 'empty.txt', '../x', 'missing']) {await compare(`proto ${file}`, GET, binary, get(file));}
            for (const accept of ['gzip, deflate, br', 'gzip;q=1', 'br, gzip', 'identity', 'deflate', '*']) {
                const large = await compare(`large, ${accept}`, GET, { ...binary, 'accept-encoding': accept }, get('big.txt'));
                expect(large.headers['content-encoding']).toBe(accept.startsWith('gzip,') ? 'gzip' : accept.startsWith('br') ? 'br' : undefined);
                await compare(`small, ${accept}`, GET, { ...json, 'accept-encoding': accept }, JSON.stringify({ root, path: 'src/b.ts' }));
                await compare(`many, ${accept}`, LIST, { ...json, 'accept-encoding': accept }, JSON.stringify({ root, path: 'many' }));
            }
        }, 60_000);

        it('lists folders for the picker like the Node server', async () => {
            const server = { kind: 'ROOT_KIND_SERVER' };
            for (const req of [
                { path: outside }, { path: outside, showHidden: true }, { path: `${outside}/` }, { path: ` ${outside} ` }, { path: path.join(base, 'repo') }, { path: '/' },
                { path: path.join(outside, 'missing') }, { path: path.join(outside, 'secret.txt') }, {}, { path: '~' }, { path: '~/' }, { path: '~nobody' }, { path: '.' },
                { path: `${outside}/../repo` }, { path: 'C:\\' }, { path: '\\\\localhost\\missing' },
            ]) {
                await compare(`browse ${JSON.stringify(req)}`, LIST, json, JSON.stringify({ root: server, ...req }));
            }
            const listed = JSON.parse(text(await compare('fields', LIST, json, JSON.stringify({ root: server, path: outside })))) as { files: unknown[] };
            expect(listed.files).toEqual([{ path: `${outside.replace(/\\/g, '/')}/checkout`, name: 'checkout', isDir: true, isGitRepo: true }]);
        }, 60_000);
    });
});
