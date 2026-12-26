/**
 * The answers of the Rust front, byte for byte. Two fronts get the same raw HTTP
 * requests: one directly, and one through its Node server, as from a phone. A
 * snapshot keeps what they answer.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'zlib';
import { create, fromJson, toBinary, type JsonObject, type MessageInitShape } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import {
    CheckClaudeProxyRequestSchema, GetFileRequestSchema, GetWorkItemRequestSchema, GitService, ListFilesRequestSchema, ListWorkItemsRequestSchema, ProjectService, RootKind, createCocClient, createCocTransport, SettingScopeKind, SettingService,
} from '@plusplusoneplusplus/coc-api';
import { GitWorktrees, NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { saveSandboxPluginSnapshot } from '../../src/server/sandboxes/sandbox-plugins';
import { waitForChange } from '../helpers/watch-changes';
import { expectLogged, loggedAnswer } from './answer-log';
import { addChat } from './front-chats';
import { sameServiceAnswer } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

const CHECK = '/rpc/coc.v1.SettingService/CheckClaudeProxy';
/** Headers whose values must match; Date and connection headers may not. */
const COMPARED = [
    'content-type', 'content-encoding', 'connect-content-encoding', 'cache-control', 'vary',
    'access-control-allow-origin', 'access-control-allow-credentials',
    'access-control-allow-methods', 'access-control-allow-headers', 'allow',
];

interface Answer { status: number; headers: Record<string, string | undefined>; body: string }

const unpack: Record<string, (body: Buffer) => Buffer> = { gzip: gunzipSync, br: brotliDecompressSync };

function post(baseUrl: string, path: string, headers: Record<string, string>, body: Buffer | string, method = 'POST'): Promise<Answer> {
    const url = new URL(path, baseUrl);
    return new Promise((resolve, reject) => {
        const req = http.request(url, { method, headers: 'transfer-encoding' in headers ? headers : { ...headers, 'content-length': String(Buffer.byteLength(body)) } }, res => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
                const body = Buffer.concat(chunks);
                resolve({
                    status: res.statusCode ?? 0,
                    headers: Object.fromEntries(COMPARED.map(name => [name, res.headers[name] as string | undefined])),
                    // The two sides may pack the same bytes differently.
                    body: (unpack[res.headers['content-encoding'] ?? '']?.(body) ?? body).toString('base64'),
                });
            });
        });
        // Name the request that hangs, which a test timeout can't.
        req.setTimeout(20_000, () => req.destroy(new Error(`no answer within 20s from ${url.href} to ${Buffer.from(body).toString().slice(0, 300)}`)));
        req.on('error', reject);
        req.end(body);
    });
}

/** An error without its parser's own words for text that is no JSON, or bytes that are no message. */
const withoutWords = (error: string) => error.replace(/( from JSON: |parse binary: )[^{}]*(?="})/, '$1…');

/** With the keys of its objects in order: Rust keeps none in the settings' maps. */
const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted)
    : value === null || typeof value !== 'object' ? value : Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1).map(([key, entry]) => [key, sorted(entry)]));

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

/**
 * A repo with an upstream, a branch of three commits (an edit, a rename, a
 * binary file) and staged, unstaged and untracked changes. Answers a commit of
 * the branch to ask about.
 */
function makeRepo(dir: string): { root: string; renamed: string; binary: string } {
    const root = path.join(dir, 'repo');
    const remote = path.join(dir, 'remote.git');
    const run = (cwd: string, ...args: string[]) => execFileSync('git', [
        '-c', 'user.name=Té Ster', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args,
    ], { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: '2026-01-02T03:04:05+02:00', GIT_COMMITTER_DATE: '2026-01-02T03:04:05+02:00' } }).trim();
    const git = (...args: string[]) => run(root, ...args);
    const write = (name: string, content: string | Buffer) => fs.writeFileSync(path.join(root, name), content);
    const commit = (message: string) => { git('add', '-A'); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };
    fs.mkdirSync(root, { recursive: true });
    run(dir, 'init', '-q', '--bare', '-b', 'main', remote);
    git('init', '-q', '-b', 'main');
    git('config', 'core.autocrlf', 'false');
    git('remote', 'add', 'origin', remote);
    write('a.txt', Array.from({ length: 40 }, (_, i) => `line ${i}\n`).join(''));
    write('é name.ts', 'export const x = 1;\n');
    commit('first "commit"\n\nA body\twith é, 😀 and <tags>.\n');
    git('push', '-q', '-u', 'origin', 'main');
    git('remote', 'set-head', 'origin', 'main');
    git('checkout', '-q', '-b', 'topic');
    write('a.txt', Array.from({ length: 40 }, (_, i) => `line ${i === 20 ? 'twenty' : i}\n`).join(''));
    commit('second: 100% done');
    git('mv', 'a.txt', 'b.txt');
    const renamed = commit('rename it');
    write('bin.dat', Buffer.from([0, 1, 2, 0, 255]));
    const binary = commit('binary');
    write('b.txt', 'staged\n');
    git('add', 'b.txt');
    write('b.txt', 'unstaged\n');
    write('new.txt', 'one\ntwo');
    write('empty.txt', '');
    return { root, renamed, binary };
}

const component = { skills: [], agents: [], commands: [], mcpServers: [], hooks: false, lspServers: false, bin: false };
/** A plugin store with installed plugins from a repo, a folder and a marketplace, and catalogs that offer more. */
const pluginState = {
    version: 1,
    marketplaces: [
        {
            name: 'market', source: { kind: 'github', host: 'github.com', owner: 'o', repo: 'market', ref: 'v1' }, description: 'Té "market"',
            sha: '0123456789abcdef0123', fetchedWith: 'someone', fetchedAt: '2026-01-02T03:04:05.678Z', autoUpdate: false,
            catalog: [
                { name: 'git', description: 'From the catalog', category: 'dev', displayName: 'Git tools', author: 'A', homepage: 'https://example.com', source: { kind: 'path', path: 'git' } },
                { name: 'in-market', source: { kind: 'path', path: 'plugins/in market' } },
                { name: 'hosted', version: '2.0', description: 'Elsewhere', source: { kind: 'github', owner: 'x', repo: 'y', ref: 'main', path: 'sub' } },
                { name: 'odd', author: 'B', source: { kind: 'unsupported', type: 'npm' } },
            ],
        },
        { name: 'local', source: { kind: 'local', path: '/srv/plugins' }, fetchedAt: 'never', catalog: [{ name: 'near', source: { kind: 'path', path: 'near' } }] },
    ],
    plugins: [
        {
            id: 'git@market', name: 'git', marketplace: 'market', version: '1.2.0', dir: '/none/git', installedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-03T00:00:00.000Z',
            source: { kind: 'github', host: 'github.com', owner: 'o', repo: 'git', path: 'tools/git', sha: 'fedcba9876543210' }, update: { sha: '1111111222', needsConfirm: true },
            manifest: { name: 'git', version: '1.1.0', format: 'claude', providers: ['claude', 'copilot'], components: { ...component, skills: ['s1', 's2'], commands: ['c'], mcpServers: ['m'], hooks: true, bin: true } },
        },
        {
            id: 'folder@direct', name: 'folder', marketplace: 'direct', dir: '/srv/folder', installedAt: '', updatedAt: '',
            source: { kind: 'local', path: '/srv/folder' }, manifest: { name: 'folder', description: 'Mine', author: 'Me', format: 'none', providers: [], components: component }, update: {},
        },
        {
            id: 'in-market@market', name: 'in-market', marketplace: 'market', dir: '/none/in', installedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
            source: { kind: 'marketplace', path: 'plugins/in market', sha: 'abcdefabcdef' }, manifest: { name: 'in-market', format: 'copilot', providers: ['copilot'], components: { ...component, agents: ['a'], lspServers: true } }, update: { version: '9' },
        },
    ],
    enablement: {
        global: { 'git@market': false, 'global@coc': true }, projects: { p1: { 'git@market': true, 'global@coc': false } }, chats: { c1: { 'folder@direct': false, 'global@coc': true } },
    },
    settings: { autoUpdate: true },
};

describe.skipIf(why !== undefined)(`Rust front services${why ? ` [skipped: ${why}]` : ''}`, () => {
    let node: RustFront;
    let rust: RustFront;
    let proxy: Awaited<ReturnType<typeof fakeProxy>>;
    beforeAll(async () => {
        // Both servers' commits get the same shas.
        const dates = { GIT_AUTHOR_DATE: '2026-02-03T04:05:06Z', GIT_COMMITTER_DATE: '2026-02-03T04:05:06Z' };
        const owners = { ...dates, COC_SERVICE_OWNER_GIT_SERVICE: 'server', COC_STORE_OWNER_GIT_OPS: 'server' };
        [node, rust, proxy] = await Promise.all([
            startRustFront('127.0.0.1', owners),
            startRustFront('127.0.0.1', owners),
            fakeProxy(),
        ]);
    }, 120_000);
    afterAll(async () => {
        await Promise.all([node?.close(), rust?.close(), proxy?.close()]);
    });

    /** How a call comes to the first front: through its Node server, as from a phone. */
    const through = (front: RustFront) => front === node ? '?node' : '';

    /** The answers, for a snapshot; `folders` as `loggedAnswer` takes them. */
    let log: string[] = [];
    const keep = (name: string, answer: Answer, folders?: Record<string, string>) => {
        // The proto answers have the same fields, with folders in them that can't be named.
        if (answer.headers['content-type'] === 'application/proto') {return;}
        log.push(loggedAnswer(name, answer.status, Buffer.from(answer.body, 'base64').toString(), folders));
    };
    /** A Git answer; git's own words differ between its versions. */
    const keepGit = (request: JsonObject, answer: { status?: number; text: string }, folders?: Record<string, string>) => {
        const failed = answer.status !== 200 || answer.text.includes(' failed: ') || !/^\{(\}|"success":true|"(?!code|message))/.test(answer.text);
        log.push(loggedAnswer(JSON.stringify(request), answer.status ?? 0, failed ? answer.text.replace(/(failed|error|fatal|hint)\b.*/s, '$1…') : answer.text, folders));
    };
    beforeEach(() => { log = []; });

    const json = { 'content-type': 'application/json' };
    const protoHeaders = { 'content-type': 'application/proto' };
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
        ['unknown length', { ...json, 'transfer-encoding': 'chunked' }, `{"baseUrl":"${proxy.url}"}`],
        ['long body', json, `{"baseUrl":"${proxy.url}","unknown":"${'x'.repeat(200_000)}"}`],
        ['charset', { 'content-type': 'application/json; charset=utf-8' }, '{}'],
        ['loopback origin', { ...json, origin: 'http://localhost:4000' }, '{}'],
        ['other origin', { ...json, origin: 'http://192.0.2.1:4000' }, '{}'],
        ['wrong field type', json, '{"baseUrl":5}'],
        ['not an object', json, '[]'],
        ['not JSON', json, 'nope'],
        ['proto empty', protoHeaders, Buffer.alloc(0)],
        ['proto healthy', protoHeaders, proto(proxy.url)],
        ['proto refused', protoHeaders, proto('http://example.com')],
        ['proto undecodable', protoHeaders, Buffer.from([0x0a, 0x02, 0xff, 0xfe])],
        ...([['gzip', gzipSync], ['br', brotliCompressSync]] as const).flatMap(([name, pack]): Array<[string, Record<string, string>, Buffer | string]> => {
            const packed = { ...json, 'content-encoding': name };
            const body = pack(`{"baseUrl":"${proxy.url}"}`);
            return [
                [`${name}`, packed, body],
                [`${name}, proto`, { ...protoHeaders, 'content-encoding': name }, pack(proto(proxy.url))],
                [`${name}, chunked`, { ...packed, 'transfer-encoding': 'chunked' }, body],
                [`${name}, empty, not JSON`, packed, ''],
                [`${name}, not packed`, packed, '{}'],
                [`${name}, cut`, packed, body.subarray(0, -2)],
                [`${name}, more after it`, packed, Buffer.concat([body, Buffer.from('more')])],
                [`${name}, zeros after it`, packed, Buffer.concat([body, Buffer.alloc(3)])],
                [`${name}, not JSON`, packed, pack('nope')],
                // The error is long enough to be packed, too.
                [`${name}, a long error`, packed, pack(`{"baseUrl":${JSON.stringify({ x: 'y'.repeat(2000) })}}`)],
                [`${name}, a long error for a client that takes none`, { ...packed, 'accept-encoding': 'identity' }, pack(`{"${'n'.repeat(2000)}":1,"baseUrl":[]}`)],
            ];
        }),
        ['two members', { ...json, 'content-encoding': 'gzip' }, Buffer.concat([gzipSync('{'), gzipSync('}')])],
        ['identity', { ...json, 'content-encoding': 'identity' }, '{}'],
        ['unknown compression', { ...json, 'content-encoding': 'zstd', 'connect-timeout-ms': 'soon' }, '{}'],
        ['compression in capitals', { ...json, 'content-encoding': 'GZIP' }, gzipSync('{}')],
        ['compression of a stream', { ...json, 'connect-content-encoding': 'zstd' }, '{}'],
        ['wrong deadline', { ...json, 'connect-timeout-ms': '5s' }, 'nope'],
        ['deadline', { ...json, 'connect-timeout-ms': '20000' }, '{}'],
        ['other protocol version', { ...json, 'connect-protocol-version': '2' }, '{}'],
        ['no type', {}, '{}'],
        ['type in capitals', { 'content-type': 'Application/JSON; Charset=UTF8' }, '{}'],
        ['other charset', { 'content-type': 'application/json; charset=latin1' }, '{}'],
        ['type of a stream', { 'content-type': 'application/connect+json' }, '{}'],
        ['other type', { 'content-type': 'text/plain', origin: 'http://localhost:4000' }, '{}'],
    ];

    it('answers CheckClaudeProxy the same either way', async () => {
        for (const [name, headers, body] of cases()) {
            const [fromNode, fromRust] = await Promise.all([node, rust].map(front => post(front.url, `${CHECK}${through(front)}`, headers, body)));
            for (const answer of /not JSON|undecodable/.test(name) ? [fromNode, fromRust] : []) {
                answer.body = withoutWords(Buffer.from(answer.body, 'base64').toString());
            }
            expect({ name, ...fromRust }).toEqual({ name, ...fromNode });
            log.push(loggedAnswer(name, fromRust.status, /not JSON|undecodable/.test(name) ? fromRust.body : Buffer.from(fromRust.body, 'base64').toString(), { [proxy.url]: 'PROXY' }));
        }
        expectLogged(log);
        for (const [method, target] of [['GET', CHECK], ['PUT', CHECK], ['HEAD', CHECK], ['POST', `${CHECK}?x=1`], ['GET', '/rpc/coc.v1.ServerService/BatchReads']]) {
            const [fromNode, fromRust] = await Promise.all([node, rust].map(front => post(front.url, target, json, '{}', method)));
            expect({ method, target, ...fromRust }).toEqual({ method, target, ...fromNode });
        }
    }, 60_000);

    it('answers the Git reads the same either way', async () => {
        const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-git-')));
        const { root, renamed, binary } = makeRepo(dir);
        const add = async (front: RustFront) => {
            const { repo } = await createCocClient(ProjectService, createCocTransport({ baseUrl: front.url })).createRepo({ rootPath: root, name: 'front-git' });
            return repo!.id;
        };
        const [nodeId, rustId] = await Promise.all([add(node), add(rust)]);
        const { diff, listCommits, getCommit, compare, blame, listBranches, getStatus } = GitService.method;
        // One chat is bound to a full sha, one to the short sha it was opened with.
        const short = binary.slice(0, 9);
        for (const [front, repoId] of [[node, nodeId], [rust, rustId]] as const) {
            const git = createCocClient(GitService, createCocTransport({ baseUrl: front.url }));
            await git.run({ repoId, op: { case: 'bindChat', value: { sha: renamed, chatId: 'chat-full' } } });
            await git.run({ repoId, op: { case: 'bindChat', value: { sha: short, chatId: 'chat-short' } } });
            expect((await git.getCommit({ repoId, sha: renamed.slice(0, 7) })).commit?.chatId).toBe('chat-full');
            expect((await git.getCommit({ repoId, sha: short })).commit?.chatId).toBe('chat-short');
        }
        const upstream = 'COMPARE_BASE_UPSTREAM';
        const calls: Array<[typeof diff | typeof listCommits | typeof getCommit | typeof compare | typeof blame | typeof listBranches | typeof getStatus, JsonObject]> = [
            [getStatus, {}],
            [getStatus, { refresh: true }],
            [getStatus, { skipBranch: true }],
            [getStatus, { skipChanges: true }],
            [getStatus, { skipBranch: true, skipChanges: true }],
            [getStatus, { notes: true }],
            [getStatus, { notesMirror: true }],
            [compare, {}],
            [compare, { base: upstream }],
            [compare, { base: 'COMPARE_BASE_DEFAULT_BRANCH', refresh: true }],
            [blame, { path: 'b.txt' }],
            [blame, { path: 'é name.ts' }],
            [blame, {}],
            [blame, { path: 'gone.txt' }],
            [blame, { path: '../outside.txt' }],
            [listBranches, {}],
            [listBranches, { remote: true }],
            [listBranches, { pageSize: 1 }],
            [listBranches, { pageSize: 1, pageToken: '1' }],
            [listBranches, { query: 'top' }],
            [listBranches, { pageToken: 'x' }],
            [listCommits, {}],
            [listCommits, { pageSize: 2 }],
            [listCommits, { pageSize: 2, pageToken: '2', refresh: true }],
            [listCommits, { pageSize: -1, pageToken: '99' }],
            [listCommits, { query: 'RENAME' }],
            [listCommits, { pageToken: '-1' }],
            [listCommits, { path: 'b.txt' }],
            [listCommits, { path: 'b.txt', pageSize: 1 }],
            [listCommits, { path: 'gone.txt' }],
            [listCommits, { path: '../outside.txt' }],
            [getCommit, { sha: renamed }],
            [getCommit, { sha: short }],
            [getCommit, { sha: binary, skipFiles: true }],
            [getCommit, { sha: `${renamed}^` }],
            [getCommit, { sha: '0123456789' }],
            [getCommit, { sha: 'HEAD' }],
            [getCommit, {}],
            [diff, {}],
            [diff, { stage: 'CHANGE_STAGE_UNSPECIFIED' }],
            [diff, { stage: 'CHANGE_STAGE_STAGED', path: 'b.txt' }],
            [diff, { stage: 'CHANGE_STAGE_UNSTAGED', path: 'b.txt', full: true }],
            [diff, { stage: 'CHANGE_STAGE_UNSTAGED' }],
            [diff, { stage: 'CHANGE_STAGE_UNTRACKED', path: 'new.txt' }],
            [diff, { stage: 'CHANGE_STAGE_UNTRACKED', path: path.join(root, 'new.txt') }],
            [diff, { stage: 'CHANGE_STAGE_UNTRACKED', path: 'empty.txt' }],
            [diff, { stage: 'CHANGE_STAGE_UNTRACKED', path: 'b.txt' }],
            [diff, { stage: 'CHANGE_STAGE_STAGED', path: 'b.txt', sides: true }],
            [diff, { stage: 'CHANGE_STAGE_UNSTAGED', path: 'b.txt', sides: true }],
            [diff, { stage: 'CHANGE_STAGE_STAGED', sides: true }],
            [diff, { commitSha: renamed }],
            [diff, { commitSha: renamed, path: 'b.txt' }],
            [diff, { commitSha: renamed, path: 'b.txt', oldPath: 'a.txt' }],
            [diff, { commitSha: renamed, path: 'b.txt', sides: true }],
            [diff, { commitSha: binary, path: 'bin.dat' }],
            [diff, { commitSha: binary, path: 'bin.dat', sides: true }],
            [diff, { commitSha: '0123456789' }],
            [diff, { commitSha: '0123456789', path: 'b.txt', sides: true }],
            [diff, { compare: 'COMPARE_BASE_DEFAULT_BRANCH' }],
            [diff, { compare: upstream, path: 'b.txt' }],
            [diff, { compare: upstream, path: 'b.txt', sides: true }],
            [diff, { formatPatch: { shas: [renamed] } }],
            [diff, { notes: true }],
        ];
        try {
            for (const [method, request] of calls) {
                const name = `${method.name} ${JSON.stringify(request)}`;
                const send = (front: RustFront, repoId: string, headers: Record<string, string>) => {
                    const body = { repoId, ...request };
                    return post(front.url, `/rpc/${GitService.typeName}/${method.name}${through(front)}`, headers,
                        headers === json ? JSON.stringify(body) : Buffer.from(toBinary(method.input, fromJson(method.input, body))));
                };
                for (const headers of [json, protoHeaders]) {
                    const [fromNode, fromRust] = await Promise.all([send(node, nodeId, headers), send(rust, rustId, headers)]);
                    // The ids differ between the servers; answers that name one are Node's.
                    expect({ name, ...fromRust, text: Buffer.from(fromRust.body, 'base64').toString() })
                        .toEqual({ name, ...fromNode, text: Buffer.from(fromNode.body, 'base64').toString() });
                    // A patch ends with git's version.
                    if (headers === json && !('formatPatch' in request)) {
                        keepGit({ [method.name]: request }, { status: fromRust.status, text: Buffer.from(fromRust.body, 'base64').toString() }, { [dir]: 'DIR' });
                    }
                }
            }
            // A commit's chat moves with it and is archived for a new one.
            const [oldSha, newSha] = [renamed, 'c'.repeat(40)];
            const chats = await Promise.all([[node, nodeId], [rust, rustId]].map(async ([to, repoId]) => {
                const front = to as RustFront;
                const store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
                try {
                    await store.addProcess({
                        id: 'queue_about-commit', type: 'chat', promptPreview: '', fullPrompt: '', status: 'completed', startTime: new Date(0),
                        metadata: { type: 'chat', workspaceId: 'w', commitChat: { commitHash: oldSha, commitMessage: 'Rename' } },
                    } as unknown as AIProcess);
                    const answers = [];
                    for (const op of [
                        { bindChat: { sha: oldSha, chatId: 'about-commit' } }, { rebindChat: { oldSha, newSha } }, { rebindChat: { oldSha, newSha } },
                        { freshChat: newSha }, { freshChat: newSha }, { bindChat: { sha: newSha, chatId: 'gone' } }, { freshChat: newSha },
                        { bindChat: { sha: newSha, chatId: 'gone' } }, { unbindChat: newSha }, { unbindChat: newSha }, { unbindChat: 'HEAD' },
                        { bindChat: { sha: 'ABCDEF', chatId: 'x' } }, { bindChat: { sha: newSha } }, { rebindChat: { oldSha, newSha: '' } }, { freshChat: '' },
                    ]) {
                        const answer = await post(front.url, `/rpc/${GitService.typeName}/Run${through(front)}`, json, JSON.stringify({ repoId, ...op }));
                        const chat = await store.getProcess('queue_about-commit');
                        answers.push({ op, status: answer.status, text: Buffer.from(answer.body, 'base64').toString(), metadata: chat?.metadata, archived: chat?.archived });
                    }
                    return answers;
                } finally {
                    store.close();
                }
            }));
            expect(chats[1]).toEqual(chats[0]);
            log.push(...chats[1].map(answer => loggedAnswer('chat', answer.status, JSON.stringify(answer))));
            expectLogged(log);
            expect(chats[1][1]).toMatchObject({ status: 200, metadata: { commitChat: { commitHash: newSha, commitMessage: 'Rename' } } });
            expect(chats[1][3]).toMatchObject({ status: 200, archived: true });
            // A broken repo, a detached commit, and more untracked files than are listed.
            const status = async (name: string, request: JsonObject = {}) => {
                const send = (front: RustFront, repoId: string) => post(front.url, `/rpc/${GitService.typeName}/GetStatus${through(front)}`, json, JSON.stringify({ repoId, ...request }));
                const answers = await Promise.all([send(node, nodeId), send(rust, rustId)]);
                const [fromNode, fromRust] = answers.map(({ body, ...answer }) => ({ name, ...answer, text: Buffer.from(body, 'base64').toString() }));
                expect(fromRust).toEqual(fromNode);
                return fromRust.text;
            };
            execFileSync('git', ['checkout', '-q', '--detach'], { cwd: root });
            expect(await status('detached')).toContain('"detachedSha"');
            for (let i = 0; i < 505; i++) {fs.writeFileSync(path.join(root, `untracked ${i} é.txt`), '');}
            expect(await status('many untracked')).toContain('"untrackedTruncated":true');
            fs.renameSync(path.join(root, '.git'), path.join(dir, 'git-away'));
            await status('not a repo');
            const failure = await post(rust.url, `/rpc/${GitService.typeName}/GetStatus`, json, JSON.stringify({ repoId: rustId, refresh: true }));
            expect(failure.status).toBe(500);
            expect(JSON.parse(Buffer.from(failure.body, 'base64').toString())).toMatchObject({ code: 'internal', message: expect.stringContaining('not a git repository') });
            const unknown = await Promise.all([node, rust].map(front => post(front.url, `/rpc/coc.v1.GitService/Compare${through(front)}`, json, '{"repoId":"nope"}')));
            expect(unknown[1]).toEqual(unknown[0]);
            expect(unknown[1].status).toBe(404);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, 180_000);

    it('answers GetOperation from its own store, whichever way the call comes', async () => {
        const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-ops-')));
        try {
            const transport = createCocTransport({ baseUrl: rust.url });
            const { root } = makeRepo(dir);
            const { repo } = await createCocClient(ProjectService, transport).createRepo({ rootPath: root, name: 'front-ops' });
            const git = createCocClient(GitService, transport);
            const repoId = repo!.id;
            // `topic` tracks no branch and the tree is dirty, so the pull fails with git's words.
            const { jobId } = await git.run({ repoId, op: { case: 'pull', value: {} } });
            let operation = (await git.getOperation({ repoId, id: jobId })).operation;
            for (let i = 0; i < 100 && operation?.status === 'running'; i++) {
                await new Promise(resolve => setTimeout(resolve, 100));
                operation = (await git.getOperation({ repoId, id: jobId })).operation;
            }
            expect(operation).toMatchObject({ id: jobId, kind: 'pull', status: 'failed' });
            await createCocClient(SettingService, transport).updateSettings({
                scope: { kind: SettingScopeKind.WORKSPACE, id: repoId }, values: { autoPull: fromJson(ValueSchema, { enabled: true, intervalMinutes: 60 }) },
            });
            const statusFrom = (query: string) => post(rust.url, `/rpc/${GitService.typeName}/GetStatus${query}`, json, JSON.stringify({ repoId }));
            await expect.poll(async () => Buffer.from((await statusFrom('?node')).body, 'base64').toString(), { timeout: 10_000 }).toContain('nextRunAt');
            const [status, statusFromNode] = await Promise.all(['', '?node'].map(statusFrom));
            expect(status).toEqual(statusFromNode);
            expect(JSON.parse(Buffer.from(status.body, 'base64').toString())).toMatchObject({ autoPull: { enabled: true, intervalMinutes: 60, nextRunAt: expect.any(String) } });
            const url = `/rpc/${GitService.typeName}/GetOperation`;
            for (const request of [{}, { kind: 'pull' }, { kind: 'push' }, { id: jobId }, { id: 'nope' }]) {
                const input = GitService.method.getOperation.input;
                const body = { repoId, ...request };
                for (const [headers, bytes] of [[json, JSON.stringify(body)], [protoHeaders, Buffer.from(toBinary(input, fromJson(input, body)))]] as const) {
                    // The front leaves a call with a query to Node.
                    const [fromRust, fromNode] = await Promise.all([post(rust.url, url, headers, bytes), post(rust.url, `${url}?node`, headers, bytes)]);
                    expect({ request, ...fromRust }).toEqual({ request, ...fromNode });
                }
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, 60_000);

    it('lists and removes the worktrees of isolated runs the same either way', async () => {
        const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-worktrees-')));
        const database = new NativeDatabase(path.join(rust.dataDir, 'processes.db'));
        try {
            const transport = createCocTransport({ baseUrl: rust.url });
            // On both servers: other tests compare their settings.
            const setting = (on: boolean) => Promise.all([node, rust].map(({ url }) => createCocClient(SettingService, createCocTransport({ baseUrl: url })).updateSettings({
                scope: { kind: SettingScopeKind.SERVER }, values: { 'features.gitWorktreeExecution': fromJson(ValueSchema, on) },
            })));
            const { root } = makeRepo(dir);
            const { repo } = await createCocClient(ProjectService, transport).createRepo({ rootPath: root, name: 'front-worktrees' });
            const repoId = repo!.id;
            const worktrees = new GitWorktrees(database, rust.dataDir);
            const make = (runId: string, more = {}) => worktrees.create(root, { workspaceId: repoId, runId, slug: 'Fix login', ...more });
            const list = (id = repoId) => sameServiceAnswer<{ worktrees?: JsonObject[] }>(rust.url, GitService, 'listWorktrees', { repoId: id });
            const remove = (id: string) => sameServiceAnswer<JsonObject>(rust.url, GitService, 'run', { repoId, removeWorktree: id });

            const clean = await make('run-clean');
            await make('run-chat', { processId: 'queue_busy', baseRef: 'HEAD~1' });
            await make('run-dirty', { ralphSessionId: 'gone' });
            fs.writeFileSync(path.join(rust.dataDir, 'repos', repoId, 'git-worktrees', 'run-dirty', 'wip.txt'), 'wip');
            database.prepare('INSERT INTO processes (id, workspace_id, status, start_time) VALUES (?, ?, ?, ?)').run('queue_busy', repoId, 'running', new Date().toISOString());

            await setting(false);
            expect(await list()).toEqual({});
            expect(await remove('run-clean')).toMatchObject({ code: 'invalid_argument' });
            await setting(true);
            expect((await list()).worktrees?.map(w => w.id)).toEqual(['run-dirty', 'run-chat', 'run-clean']);
            expect(await remove('')).toMatchObject({ code: 'invalid_argument' });
            expect(await remove('nope')).toMatchObject({ code: 'not_found' });
            expect(await remove('run-chat')).toMatchObject({ code: 'aborted', message: expect.stringContaining('still running') });
            expect(await remove('run-dirty')).toMatchObject({ code: 'aborted', message: expect.stringContaining('modified or untracked') });
            // The first request removes it; the others find it removed.
            const removed = await createCocClient(GitService, transport).run({ repoId, op: { case: 'removeWorktree', value: 'run-clean' } });
            expect(removed).toMatchObject({ success: true, alreadyRemoved: false, worktree: { id: 'run-clean', status: 'cleaned' } });
            expect(fs.existsSync(clean.path)).toBe(false);
            expect(await remove('run-clean')).toMatchObject({ success: true, alreadyRemoved: true });
            await list();
        } finally {
            database.close();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, 60_000);

    it('runs the local Git operations the same either way, and open pages hear of them', async () => {
        const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-run-')));
        const url = `/rpc/${GitService.typeName}/Run`;
        const sides = await Promise.all([node, rust].map(async (front, i) => {
            const { root } = makeRepo(path.join(dir, String(i)));
            const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
            git('config', 'user.name', 'T');
            git('config', 'user.email', 't@example.com');
            git('config', 'commit.gpgsign', 'false');
            const { repo } = await createCocClient(ProjectService, createCocTransport({ baseUrl: front.url })).createRepo({ rootPath: root, name: 'front-run' });
            const repoId = repo!.id;
            /** The answer, this side's folder taken out. */
            const run = async (op: JsonObject, method = 'Run') => {
                const { body, ...answer } = await post(front.url, `${url.replace('Run', method)}${through(front)}`, json, JSON.stringify({ repoId, ...op }));
                const folder = path.dirname(root);
                // Git names the folder with forward slashes on Windows too.
                const text = Buffer.from(body, 'base64').toString().replaceAll(JSON.stringify(folder).slice(1, -1), '<dir>').replaceAll(folder.replaceAll('\\', '/'), '<dir>');
                return { ...answer, text };
            };
            return { front, root, git, repoId, run };
        }));
        const both = async (op: JsonObject) => {
            const [fromNode, fromRust] = await Promise.all(sides.map(side => side.run(op)));
            expect({ op, ...fromRust }).toEqual({ op, ...fromNode });
            const [nodeStatus, rustStatus] = await Promise.all(sides.map(side => side.run({}, 'GetStatus')));
            expect({ after: op, ...rustStatus }).toEqual({ after: op, ...nodeStatus });
            keepGit(op, fromRust);
            return fromRust.text;
        };
        /** Like `both`, and each server's open pages hear that its repo changed. */
        const heard = async (op: JsonObject) => {
            const answers = await Promise.all(sides.map(async side => {
                let answer: ReturnType<typeof side.run> | undefined;
                await waitForChange(side.front.url, 'git', () => (answer = side.run(op)), changed => changed.workspaceIds.includes(side.repoId));
                return answer;
            }));
            expect(answers[1]).toEqual(answers[0]);
        };
        const write = (name: string, content: string) => sides.forEach(side => fs.writeFileSync(path.join(side.root, name), content));
        const same = (...args: string[]) => {
            const [inNode, inRust] = sides.map(side => side.git(...args));
            expect(inRust).toBe(inNode);
            return inRust;
        };
        /** A background operation on both: jobs that read the same once settled. */
        const job = async (op: JsonObject, status: string) => {
            const settled = await Promise.all(sides.map(async side => {
                const { jobId } = JSON.parse((await side.run(op)).text) as { jobId: string };
                expect(jobId).toMatch(/^[a-z-]+-\d{13}-[a-z0-9]{1,6}$/);
                for (let i = 0; ; i++) {
                    const { operation } = JSON.parse((await side.run({ id: jobId }, 'GetOperation')).text) as { operation: JsonObject };
                    if (operation.status !== 'running' || i === 100) {
                        return { ...operation, id: '', startedAt: typeof operation.startedAt, finishedAt: typeof operation.finishedAt };
                    }
                    await new Promise(resolve => setTimeout(resolve, 100));
                }
            }));
            expect(settled[1]).toEqual(settled[0]);
            expect(settled[1]).toMatchObject({ status, finishedAt: 'string' });
            keepGit(op, { status: 200, text: JSON.stringify(settled[1]) });
        };
        try {
            await heard({ unstage: { paths: ['b.txt'] } });
            for (const op of [
                { stage: { paths: ['b.txt', 'new.txt'] } },
                { stage: { paths: ['gone.txt'] } },
                { stage: { paths: ['b.txt', 'gone.txt'] } },
                { stage: { paths: [] } },
                { stage: { paths: ['../x'] } },
                { unstage: { paths: ['new.txt'] } },
                { revert: { path: 'b.txt', stage: 'CHANGE_STAGE_STAGED', expected: [{ path: 'b.txt', stage: 'CHANGE_STAGE_STAGED', status: 'D' }] } },
                { revert: { path: 'b.txt', stage: 'CHANGE_STAGE_STAGED' } },
                { commit: { message: '' } },
                { commit: { message: ' third é \n' } },
                { amend: { title: '' } },
                { amend: { title: 'third, again', body: 'why\n\nbecause' } },
                { deleteUntracked: { paths: ['empty.txt', 'gone.txt'] } },
                { deleteUntracked: { paths: [] } },
            ]) {await both(op);}
            write('b.txt', 'mine\n');
            for (const op of [
                { discard: { paths: ['b.txt'] } },
                { discard: { paths: ['gone.txt'] } },
                { stash: {} },
                { stashPop: {} },
                { stashPop: {} },
                { branchCreate: { name: 'side' } },
                { branchCreate: { name: 'side' } },
                { branchCreate: { name: 'bad name' } },
                { branchRename: { oldName: 'side', newName: 'other' } },
                { branchRename: { oldName: 'side', newName: 'x' } },
                { branchDelete: { name: 'other' } },
                { branchDelete: { name: 'topic', force: true } },
                { branchDelete: {} },
                { branchCreate: { name: 'work', checkout: true } },
            ]) {await both(op);}
            write('b.txt', 'theirs\n');
            await both({ stash: { message: 'kept' } });
            same('stash', 'list');
            await both({ stashPop: {} });
            await both({ cherryPick: { shas: ['topic'] } }); // refused: the tree is dirty
            expect(await both({ branchSwitch: 'topic' })).toContain('or conflicts'); // the popped stash conflicts
            await both({ commit: { message: 'work' } });
            for (const name of ['', 'gone', 'topic', 'topic']) {await both({ branchSwitch: name });}
            expect(same('branch', '--show-current')).toBe('topic');
            await heard({ branchSwitch: 'work' });
            // Not while a chat runs or waits in the repo.
            for (const status of ['running', 'queued', 'completed']) {
                const stores = sides.map(({ front }) => new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') }));
                await Promise.all(sides.map(({ repoId }, side) => addChat(stores[side], 'switch', repoId, { status })));
                expect(await both({ branchSwitch: 'work' })).toContain(status === 'completed' ? '"success":true' : 'work is active');
                await Promise.all(stores.map(store => store.removeProcess('switch')));
                stores.forEach(store => store.close());
            }
            // coc-server answers it itself.
            await sameServiceAnswer(rust.url, GitService, 'run', { repoId: sides[1].repoId, branchSwitch: 'gone' }, true, undefined, true);
            await both({ reset: { sha: 'topic' } });
            await both({ reset: { sha: 'nope' } });
            write('b.txt', 'ours\n');
            expect(await both({ branchSwitch: 'topic' })).toContain('Commit or stash');
            await both({ commit: { message: 'ours' } });
            await both({ branchCreate: { name: 'base' } });
            write('c.txt', 'c\n');
            await both({ commit: { message: 'add c' } });
            const add = same('rev-parse', 'HEAD');
            await both({ cherryPick: {} });
            await both({ cherryPick: { shas: [add], targetBranch: 'gone' } });
            await both({ cherryPick: { shas: [add], targetBranch: 'base' } });
            await both({ cherryPick: { shas: [add.replace(/./g, '0')] } });
            await both({ merge: 'gone' });
            await both({ merge: 'base' });
            await both({ reset: { sha: 'HEAD~1', mode: 'RESET_MODE_SOFT' } });
            await both({ reset: { sha: 'HEAD', mode: 'RESET_MODE_MIXED' } });
            await both({ discardAll: {} });
            same('log', '--all', '--format=%H %P %s%n%b', '--graph');
            same('status', '--porcelain');

            // Background operations. `work` has no upstream yet.
            await both({ continueOperation: {} });
            await both({ abortOperation: {} });
            await job({ rebaseAutosquash: {} }, 'failed');
            sides.forEach(side => side.git('branch', '--set-upstream-to=origin/main'));
            for (const name of ['d', 'e']) {
                write(`${name}.txt`, `${name}\n`);
                await both({ commit: { message: `add ${name}` } });
            }
            await job({ reword: { sha: same('rev-parse', 'HEAD~1'), title: 'add d, reworded' } }, 'success');
            await job({ dropCommit: same('rev-parse', 'HEAD~1') }, 'success');
            await job({ dropCommit: 'nope' }, 'failed');
            await job({ rebaseAutosquash: {} }, 'success');
            same('log', '--format=%H %s');

            // A merge that stops, then is aborted; again, then resolved.
            await both({ branchCreate: { name: 'left' } });
            write('b.txt', 'right\n');
            await both({ commit: { message: 'right' } });
            sides.forEach(side => side.git('checkout', '-q', 'left'));
            write('b.txt', 'left\n');
            await both({ commit: { message: 'left' } });
            await both({ cherryPick: { shas: [same('rev-parse', 'work')] } });
            await both({ reset: { sha: 'HEAD' } }); // the conflict stays in the tree
            expect(await both({ merge: 'work' })).toContain('merge work failed');
            expect(await both({ branchSwitch: 'work' })).toContain('Resolve the current Git operation');
            await both({ abortOperation: {} });
            await both({ merge: 'work' });
            write('b.txt', 'both\n');
            await both({ stage: { paths: ['b.txt'] } });
            await job({ continueOperation: {} }, 'success');
            same('log', '--all', '--format=%H %P %s');
            same('status', '--porcelain');

            // A submodule: changed files in it, then another commit of it.
            const { root: lib } = makeRepo(path.join(dir, 'lib'));
            sides.forEach(side => {
                side.git('clone', '-q', lib, 'sub');
                side.git('-C', 'sub', 'checkout', '-q', '--detach', '-f', 'HEAD');
            });
            write('.gitmodules', '[submodule "sub"]\n\tpath = sub\n\turl = ../lib\n');
            const status = async () => (await both({ stage: { paths: [] } }), await sides[1].run({}, 'GetStatus')).text;
            const diffs = async (...stages: string[]) => {
                for (const stage of stages) {
                    for (const request of [{ stage }, { stage, path: 'sub' }, { stage, path: 'sub', sides: true }]) {
                        const [fromNode, fromRust] = await Promise.all(sides.map(side => side.run(request, 'Diff')));
                        expect({ request, ...fromRust }).toEqual({ request, ...fromNode });
                    }
                }
            };
            await both({ stage: { paths: ['.gitmodules', 'sub'] } });
            expect(await status()).toContain('"path":"sub"');
            await diffs('CHANGE_STAGE_STAGED');
            await both({ commit: { message: 'add sub' } });
            write('sub/b.txt', 'changed in sub\n');
            expect(await status()).toContain('"path":"sub"');
            await diffs('CHANGE_STAGE_UNSTAGED');
            await both({ stage: { paths: ['sub'] } }); // nothing to stage: the commit is the same
            await both({ discard: { paths: ['sub'] } });
            sides.forEach(side => side.git('-C', 'sub', 'checkout', '-q', '-f', 'HEAD~1'));
            await diffs('CHANGE_STAGE_UNSTAGED');
            await both({ discard: { paths: ['sub'] } });
            await both({ stage: { paths: ['sub'] } });
            await diffs('CHANGE_STAGE_STAGED');
            await both({ unstage: { paths: ['sub'] } });
            await both({ stash: {} });
            await both({ stage: { paths: ['sub'] } });
            await both({ commit: { message: 'move sub' } });
            await both({ branchSwitch: 'work' });
            await both({ discardAll: {} });
            same('log', '--all', '--format=%H %P %s');
            same('status', '--porcelain');
            expectLogged(log);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, 180_000);

    it('answers a batch of reads', async () => {
        const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-batch-')));
        // Windows allows no quotes in a name.
        fs.writeFileSync(path.join(dir, process.platform === 'win32' ? "a 'b' é.txt" : 'a "b" é.txt'), 'x');
        for (let i = 0; i < 40; i++) {fs.mkdirSync(path.join(dir, `folder-${i}`));}
        const envelope = (body: string | Buffer, flags = 0) => {
            const bytes = Buffer.from(body);
            const head = Buffer.alloc(5);
            head[0] = flags;
            head.writeUInt32BE(bytes.length, 1);
            return Buffer.concat([head, bytes]);
        };
        const send = async (front: RustFront, headers: Record<string, string>, body: Buffer) => {
            const answer = await post(front.url, '/rpc/coc.v1.ServerService/BatchReads', { 'content-type': 'application/connect+json', 'connect-protocol-version': '1', ...headers }, body);
            if (answer.status !== 200) {return answer;}
            const unpack = answer.headers['connect-content-encoding'] === 'br' ? brotliDecompressSync : gunzipSync;
            const answers: { flags: number; message: { index?: number } }[] = [];
            for (let rest = Buffer.from(answer.body, 'base64'); rest.length >= 5;) {
                const end = 5 + rest.readUInt32BE(1);
                const message = rest.subarray(5, end);
                // Which answers are compressed is part of what is compared.
                const text = (rest[0] & 1 ? unpack(message) : message).toString();
                answers.push({ flags: rest[0], message: JSON.parse((rest[0] & 2 ? withoutWords(text) : text) || 'null') });
                rest = rest.subarray(end);
            }
            // Each answer comes when it is ready, so only the end has its place.
            expect((answers.at(-1)?.flags ?? 2) & 2).toBe(2);
            answers.sort((a, b) => (a.flags & 2) - (b.flags & 2) || (a.message.index ?? 0) - (b.message.index ?? 0));
            return { ...answer, body: answers };
        };
        const LIST = 'coc.v1.FileService/ListFiles';
        const picker = JSON.stringify({ root: { kind: 'ROOT_KIND_SERVER' }, path: dir });
        const reads = (...list: [string, string][]) => envelope(JSON.stringify({ reads: list.map(([method, requestJson]) => ({ method, requestJson })) }));
        const mixed = reads(
            [LIST, picker],
            ['coc.v1.ProjectService/ListRepos', '{"ids":["nope"]}'],
            [LIST, `  ${picker}\n`],
            [LIST, JSON.stringify({ root: { kind: 'ROOT_KIND_SERVER' }, path: path.join(dir, 'gone') })],
            [LIST, JSON.stringify({ root: { kind: 'ROOT_KIND_REPO', id: 'nope' }, path: '' })],
            [LIST, 'not json'],
            [LIST, ''],
            [LIST, '{"path":7}'],
            ['coc.v1.GitService/GetOperation', '{"repoId":"nope"}'],
            ['coc.v1.GitService/Compare', '{"repoId":"nope"}'],
            ['coc.v1.SettingService/CheckClaudeProxy', '{}'],
            ['coc.v1.Nope/GetIt', '{}'],
            ['coc.v1.EventService/Watch', '{}'],
        );
        const cases: [string, Record<string, string>, Buffer][] = [
            ['mixed', {}, mixed],
            ['mixed, gzip', { 'connect-accept-encoding': 'gzip' }, mixed],
            ['mixed, brotli first', { 'connect-accept-encoding': 'br, gzip' }, mixed],
            ['mixed, a deadline', { 'connect-timeout-ms': '15000' }, mixed],
            ['wrong deadline', { 'connect-timeout-ms': '15s' }, mixed],
            ['mixed, a page', { origin: 'http://localhost:4000' }, mixed],
            ['ours only', {}, reads([LIST, picker])],
            ['none ours', {}, reads(['coc.v1.ProjectService/ListRepos', '{"ids":["nope"]}'])],
            ['empty', {}, reads()],
            ['too many', {}, reads(...Array.from({ length: 65 }, (): [string, string] => [LIST, picker]))],
            ['not a batch', {}, envelope('[]')],
            ['cut', {}, mixed.subarray(0, 40)],
            ['two messages', {}, Buffer.concat([mixed, mixed])],
            ['wrong protocol', { 'connect-protocol-version': '2' }, mixed],
            ['mixed, packed', { 'connect-content-encoding': 'gzip' }, envelope(gzipSync(mixed.subarray(5)), 1)],
            ['mixed, packed with brotli for a client that takes gzip', { 'connect-content-encoding': 'br', 'connect-accept-encoding': 'gzip' }, envelope(brotliCompressSync(mixed.subarray(5)), 1)],
            ['mixed, could be packed', { 'connect-content-encoding': 'gzip' }, mixed],
            ['packed without saying so', {}, envelope(gzipSync('{}'), 1)],
            ['not packed', { 'connect-content-encoding': 'gzip' }, envelope('{}', 1)],
            ['unknown compression', { 'connect-content-encoding': 'zstd' }, mixed],
            ['no message', {}, Buffer.alloc(0)],
            ['an end', {}, envelope('{}', 2)],
            ['not JSON', {}, envelope('nope')],
            ['a call that is no read', {}, reads(['coc.v1.FileService/CreateFile', '{}'], ['', '{}'], [LIST, picker])],
            ['type of a plain call', { 'content-type': 'application/json' }, mixed],
            ['type with a charset', { 'content-type': 'application/connect+json; charset=utf-8' }, mixed],
        ];
        try {
            // A listing names its parent too: the temp folder, which is longer on macOS.
            for (const [name, headers, body] of cases) {
                const answer = await send(rust, headers, body);
                if (name.startsWith('mixed')) {expect(answer.body).toHaveLength(14);}
                log.push(loggedAnswer(name, answer.status, JSON.stringify([answer.headers, answer.body]).replaceAll(JSON.stringify(JSON.stringify(dir).slice(1, -1)).slice(1, -1), 'DIR'), { [dir]: 'DIR', [path.dirname(dir)]: 'TMP' }));
            }
            expectLogged(log);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, 60_000);

    it('reads the My Work lists the same either way', async () => {
        const LIST = '/rpc/coc.v1.WorkItemService/ListWorkItems';
        const GET = '/rpc/coc.v1.WorkItemService/GetWorkItem';
        const compare = async (name: string, method: string, headers: Record<string, string>, body: Buffer | string): Promise<Answer> => {
            const [fromNode, fromRust] = await Promise.all([post(node.url, `${method}?node`, headers, body), post(rust.url, method, headers, body)]);
            expect({ name, ...fromRust }).toEqual({ name, ...fromNode });
            keep(name, fromRust);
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
        await compare('proto list', LIST, protoHeaders, proto.list({ repoId }));
        await compare('proto page', LIST, protoHeaders, proto.list({ repoId, statuses: [1], pageSize: 3 }));
        await compare('proto elsewhere', LIST, protoHeaders, proto.list({ repoId: 'x' }));
        await compare('proto get', GET, protoHeaders, Buffer.from(toBinary(GetWorkItemRequestSchema, create(GetWorkItemRequestSchema, { repoId, id: all.workItems[0].id }))));
        write(Array.from({ length: 450 }, (_, n) => `- [ ] Item ${n}`).join('\n'), '');
        for (const req of [{}, { pageToken: '200' }, { pageToken: '400' }, { pageToken: '450' }]) {await list(req);}
        expect(log).toMatchSnapshot();
    }, 60_000);

    it('changes the My Work lists the same either way, down to the files', async () => {
        const repoId = 'my_work';
        const files = (front: RustFront) => ['Action Items.md', 'Follow Ups.md']
            .map(name => fs.readFileSync(path.join(front.dataDir, 'repos', repoId, 'notes', name), 'utf8'));
        const call = async (method: string, request: object) => {
            const body = JSON.stringify({ repoId, ...request });
            const [fromNode, fromRust] = await Promise.all([node, rust].map(async front => {
                const answer = await post(front.url, `/rpc/coc.v1.WorkItemService/${method}${front === node ? '?node' : ''}`, json, body);
                return { method, request, ...answer, body: Buffer.from(answer.body, 'base64').toString(), files: files(front) };
            }));
            expect(fromRust).toEqual(fromNode);
            log.push(loggedAnswer(`${method} ${JSON.stringify(request)}`, fromRust.status, JSON.stringify([fromRust.body, ...fromRust.files])));
            return JSON.parse(fromRust.body) as { workItem?: { id: string }; archivedCount?: number };
        };
        for (const front of [node, rust]) {
            const notes = path.join(front.dataDir, 'repos', repoId, 'notes');
            fs.mkdirSync(notes, { recursive: true });
            fs.writeFileSync(path.join(notes, 'Action Items.md'), '# Action Items\n- [ ] Same\n- [ ] Same @due(2026-08-19) #a\n\n## Archive\n- [x] Old\n');
            fs.writeFileSync(path.join(notes, 'Follow Ups.md'), '# Follow Ups\r\n## Sarah\r\n- [ ] API timeline\r\n');
        }
        for (const request of [
            {}, { title: ' ' }, { repoId: 'x', title: '' }, { repoId: 'x', title: 'a' }, { title: ' Écrire "le" parser 🎉 ' }, { title: 'Same' },
            { title: 'Ship @due(2026-09-01) #two' }, { title: 'two\nlines' }, { title: 'Ask', person: ' Sarah ' }, { title: 'Ask', person: 'Bob B.' }, { title: 'x', person: '  ' },
        ]) {await call('CreateWorkItem', request);}
        for (const request of [
            { repoId: 'x' }, {}, { workItem: {} }, { workItem: {}, updateMask: 'person,createdAt' }, { workItem: { id: 'x' }, updateMask: 'archived' },
            { workItem: { archived: true }, updateMask: 'archived,title' }, { workItem: {}, updateMask: 'archived' }, { workItem: { title: ' ' }, updateMask: 'title' },
            { workItem: { id: 'x', due: '2026-8-1' }, updateMask: 'due' }, { workItem: { id: 'x', due: '2026-08-01\n' }, updateMask: 'due' }, { workItem: { title: 'a' }, updateMask: 'title' }, { workItem: { id: 'missing' }, updateMask: 'status' },
        ]) {await call('UpdateWorkItem', request);}
        for (const [title, person] of [['Mine', ''], ['Theirs', 'Sarah']]) {
            for (const [fields, updateMask] of [
                [{ status: 'WORK_ITEM_STATUS_DONE' }, 'status'], [{ status: 'WORK_ITEM_STATUS_CREATED' }, 'status'], [{ due: '2026-10-01' }, 'due'], [{ due: '' }, 'due'],
                [{ title: ' Renamed ', status: 'WORK_ITEM_STATUS_DONE', due: '2026-99-99' }, 'title,status,due'],
            ] as const) {
                const { workItem } = await call('CreateWorkItem', { title: `${title} ${JSON.stringify(fields)}`, person });
                await call('UpdateWorkItem', { workItem: { id: workItem!.id, ...fields }, updateMask });
            }
        }
        expect((await call('UpdateWorkItem', { workItem: { archived: true }, updateMask: 'archived' })).archivedCount).toBe(2);
        await call('UpdateWorkItem', { workItem: { archived: true }, updateMask: 'archived' });
        expect(log).toMatchSnapshot();
    }, 60_000);

    it('fetches, pushes, pulls and clones the same either way, and refuses an account that is not signed in', async () => {
        const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-net-')));
        const sides = await Promise.all([node, rust].map(async (front, i) => {
            const folder = path.join(dir, String(i));
            const { root } = makeRepo(folder);
            const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
            for (const [key, value] of [['user.name', 'T'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false']]) {git('config', key, value);}
            git('reset', '-q', '--hard');
            const projects = createCocClient(ProjectService, createCocTransport({ baseUrl: front.url }));
            let repoId = (await projects.createRepo({ rootPath: root, name: 'front-net' })).repo!.id;
            /** Go on in a repo that is on GitHub since it was added. */
            const onGitHub = async () => {
                const rootPath = path.join(folder, 'github');
                execFileSync('git', ['clone', '-q', path.join(folder, 'remote.git'), rootPath]);
                execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/coc-conformance/none.git'], { cwd: rootPath });
                repoId = (await projects.createRepo({ rootPath, name: 'front-github' })).repo!.id;
            };
            fs.mkdirSync(path.join(folder, 'clones'));
            const call = async (method: string, request: JsonObject) => {
                const clone = request.clone as JsonObject | undefined;
                if (String(clone?.parentDir ?? '').trim()) {request = { clone: { ...clone, parentDir: path.join(folder, String(clone!.parentDir)) } };}
                const { body, ...answer } = await post(front.url, `/rpc/${GitService.typeName}/${method}${through(front)}`, json, JSON.stringify({ repoId, ...request }));
                // Git names the folder with forward slashes on Windows too.
                const text = Buffer.from(body, 'base64').toString().replaceAll(JSON.stringify(folder).slice(1, -1), '<dir>').replaceAll(folder.replaceAll('\\', '/'), '<dir>');
                return { ...answer, text };
            };
            return { front, git, call, onGitHub };
        }));
        const both = async (op: JsonObject) => {
            const [fromNode, fromRust] = await Promise.all(sides.map(side => side.call('Run', op)));
            expect({ op, ...fromRust }).toEqual({ op, ...fromNode });
            return fromRust.text;
        };
        const pull = async (op: JsonObject) => {
            const settled = await Promise.all(sides.map(async side => {
                const { jobId } = JSON.parse((await side.call('Run', { pull: op })).text) as { jobId: string };
                for (let i = 0; ; i++) {
                    const { operation } = JSON.parse((await side.call('GetOperation', { id: jobId })).text) as { operation: JsonObject };
                    if (operation.status !== 'running' || i === 100) {return { ...operation, id: '', startedAt: '', finishedAt: '' } as JsonObject;}
                    await new Promise(resolve => setTimeout(resolve, 100));
                }
            }));
            expect({ op, ...settled[1] }).toEqual({ op, ...settled[0] });
            return settled[1];
        };
        const same = (...args: string[]) => {
            const [inNode, inRust] = sides.map(side => side.git(...args));
            expect(inRust).toBe(inNode);
            return inRust;
        };
        try {
            // `topic` tracks nothing yet.
            await both({ push: {} });
            await both({ fetch: { currentBranchOnly: true } });
            expect(await pull({ currentBranchOnly: true })).toMatchObject({ status: 'failed' });
            await both({ push: { upToSha: same('rev-parse', 'HEAD~1') } });
            await both({ push: { upToSha: 'nope' } });
            expect(await both({ push: { setUpstream: true } })).toBe('{"success":true}');
            for (const fetch of [{}, { remote: 'origin' }, { remote: 'gone' }, { currentBranchOnly: true }]) {await both({ fetch });}
            for (const op of [{}, { rebase: true }, { currentBranchOnly: true }, { rebase: true, currentBranchOnly: true }]) {
                expect(await pull(op)).toMatchObject({ status: 'success' });
            }
            same('log', '--all', '--format=%H %s');

            const url = '../remote.git';
            for (const [clone, answer] of [
                [{ url: ` ${url} ` }, 'remote"'], [{ url, dirName: ' named ' }, 'named"'], [{ url }, 'already exists'],
                [{ url: '../gone.git' }, 'does not exist'], [{ url, parentDir: 'gone' }, 'gone'], [{ url: ' ' }, 'required'], [{ url, parentDir: ' ' }, 'required'],
            ] as const) {expect(await both({ clone: { parentDir: 'clones', ...clone } })).toContain(answer);}

            // The account chosen for the host is gone, or the list can't be read: nothing else is tried.
            await Promise.all(sides.map(side => side.onGitHub()));
            for (const [accounts, message] of [['{"version":1,"accounts":[],"defaults":{"github.com":"gone"}}', 'not signed in on this server'], ['{"accounts":[', 'is damaged']]) {
                sides.forEach(side => fs.writeFileSync(path.join(side.front.dataDir, 'accounts.json'), accounts));
                for (const op of [{ fetch: {} }, { fetch: { currentBranchOnly: true } }, { push: {} }, { push: { upToSha: 'HEAD' } }]) {
                    expect(await both(op)).toContain(message);
                }
                expect(await pull({ rebase: true })).toMatchObject({ status: 'failed', error: expect.stringContaining(message) });
            }
        } finally {
            sides.forEach(side => fs.rmSync(path.join(side.front.dataDir, 'accounts.json'), { force: true }));
            // Windows can refuse for a moment: a server may still be reading a repo's status.
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        }
    }, 120_000);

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
        // Windows has other paths, and no file links here.
        afterEach(() => expectLogged(log));
        afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

        const compare = async (name: string, method: string, headers: Record<string, string>, body: Buffer | string, kept = true): Promise<Answer> => {
            const [fromNode, fromRust] = await Promise.all([post(node.url, `${method}?node`, headers, body), post(rust.url, method, headers, body)]);
            expect({ name, ...fromRust }).toEqual({ name, ...fromNode });
            if (kept) {keep(name, fromRust, { [base]: 'BASE', [base.slice(1)]: 'BASE', [os.homedir()]: 'HOME' });}
            return fromRust;
        };
        const root = { kind: 'ROOT_KIND_REPO', id: REPO };
        const text = (answer: Answer) => Buffer.from(answer.body, 'base64').toString();

        it('lists and reads a repo the same either way', async () => {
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
                file: { path: 'src/b.ts', name: 'b.ts', size: '11', revision: '8e609bb71c20b858c77f0e9f90bb1319db8477b13f9f965f1a1e18524bf50881' },
                content: 'export {};\n', mimeType: 'application/typescript',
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
            await compare('proto list', LIST, protoHeaders, list({ root: repoRoot, depth: 3, showIgnored: true }));
            await compare('proto walk', LIST, protoHeaders, list({ root: repoRoot, path: 'src', recursive: true }));
            await compare('proto picker', LIST, protoHeaders, list({ root: { kind: RootKind.SERVER }, path: outside, showHidden: true }));
            for (const file of ['README.md', 'image.png', 'empty.txt', '../x', 'missing']) {await compare(`proto ${file}`, GET, protoHeaders, get(file));}
            for (const accept of ['gzip, deflate, br', 'gzip;q=1', 'br, gzip', 'identity', 'deflate', '*']) {
                const large = await compare(`large, ${accept}`, GET, { ...protoHeaders, 'accept-encoding': accept }, get('big.txt'));
                expect(large.headers['content-encoding']).toBe(accept.startsWith('gzip,') ? 'gzip' : accept.startsWith('br') ? 'br' : undefined);
                await compare(`small, ${accept}`, GET, { ...json, 'accept-encoding': accept }, JSON.stringify({ root, path: 'src/b.ts' }));
                await compare(`many, ${accept}`, LIST, { ...json, 'accept-encoding': accept }, JSON.stringify({ root, path: 'many' }));
            }
        }, 60_000);

        it('lists folders for the picker the same either way', async () => {
            const server = { kind: 'ROOT_KIND_SERVER' };
            for (const req of [
                { path: outside }, { path: outside, showHidden: true }, { path: `${outside}/` }, { path: ` ${outside} ` }, { path: path.join(base, 'repo') },
                { path: path.join(outside, 'missing') }, { path: path.join(outside, 'secret.txt') }, { path: '~nobody' },
                { path: `${outside}/../repo` }, { path: 'C:\\' }, { path: '\\\\localhost\\missing' },
            ]) {
                await compare(`browse ${JSON.stringify(req)}`, LIST, json, JSON.stringify({ root: server, ...req }));
            }
            // Every machine has other folders here.
            for (const req of [{}, { path: '/' }, { path: '~' }, { path: '~/' }, { path: '.' }]) {
                expect((await compare(`browse ${JSON.stringify(req)}`, LIST, json, JSON.stringify({ root: server, ...req }), false)).status).toBe(200);
            }
            const listed = JSON.parse(text(await compare('fields', LIST, json, JSON.stringify({ root: server, path: outside })))) as { files: unknown[] };
            expect(listed.files).toEqual([{ path: `${outside.replace(/\\/g, '/')}/checkout`, name: 'checkout', isDir: true, isGitRepo: true }]);
        }, 60_000);
    });

    it('saves settings the same either way', async () => {
        const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-prefs-')));
        const { root } = makeRepo(dir);
        const sides = await Promise.all([node, rust].map(async front => {
            const { repo } = await createCocClient(ProjectService, createCocTransport({ baseUrl: front.url })).createRepo({ rootPath: root, name: 'front-prefs' });
            const call = async (method: 'GetSettings' | 'UpdateSettings', scope: 'user' | 'repo' | 'server', request: JsonObject = {}) => {
                const scoped = { ...request, scope: scope !== 'repo' ? { kind: `SETTING_SCOPE_KIND_${scope.toUpperCase()}` } : { kind: 'SETTING_SCOPE_KIND_WORKSPACE', id: repo!.id } };
                const { body, ...answer } = await post(front.url, `/rpc/coc.v1.SettingService/${method}${through(front)}`, json, JSON.stringify(scoped));
                return { ...answer, body: JSON.parse(Buffer.from(body, 'base64').toString()) as { values?: JsonObject } };
            };
            return call;
        }));
        const both = async (...args: Parameters<typeof sides[0]>) => {
            const [fromNode, fromRust] = await Promise.all(sides.map(call => call(...args)));
            expect({ args, ...fromRust }).toEqual({ args, ...fromNode });
            log.push(loggedAnswer(JSON.stringify(args), fromRust.status, JSON.stringify(sorted(fromRust.body))));
            return fromRust;
        };
        try {
            for (const [scope, request] of [
                ['user', { values: { theme: 'dark', recentRemotes: ['a', 'b'] } }],
                ['user', { values: { theme: 'pink', diffWordWrap: true, nope: 1 } }],
                ['user', { values: { language: 'en' }, removeKeys: ['theme'] }],
                ['repo', { values: { defaultModel: ' m ', autoPull: { enabled: true, intervalMinutes: 30 } } }],
                ['repo', { values: { defaultModels: { ask: 'x' }, disabledLlmTools: ['web_search', 'web_search'] } }],
                ['repo', { values: { defaultModels: { ask: '' }, maxRalphIterations: 7 }, removeKeys: ['autoPull'] }],
                ['repo', { values: { maxRalphIterations: 100000 } }],
                ['repo', { values: {} }],
                ['server', { values: { 'chat.followUpSuggestions.count': 2, model: 'm' } }],
                ['server', { values: { 'chat.followUpSuggestions.count': 'many' } }],
                ['server', { values: { nope: 1 } }],
                ['server', { values: { timeout: 60 }, removeKeys: ['model'] }],
            ] as Array<['user' | 'repo' | 'server', JsonObject]>) {
                await both('UpdateSettings', scope, request);
                await both('GetSettings', scope, scope === 'server' ? { keys: ['chat.followUpSuggestions.count', 'model', 'timeout'] } : {});
            }
            expectLogged(log);
            // Changes made at the same time are all kept.
            const names = Array.from({ length: 12 }, (_, i) => `skill-${i}`);
            await Promise.all(sides.flatMap(call => names.map(name => call('UpdateSettings', 'repo', { values: { skillUsageMap: { [name]: '2026-01-01T00:00:00Z' } } }))));
            for (const call of sides) {
                const { body } = await call('GetSettings', 'repo');
                expect(Object.keys(body.values!.skillUsageMap as JsonObject).sort()).toEqual([...names].sort());
            }
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, 60_000);

    it('answers LLM tool settings and plugin reads the same whichever way a call comes', async () => {
        const repoIds: string[] = [];
        const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-ext-')));
        const { root } = makeRepo(dir);
        const sides = await Promise.all([node, rust].map(async front => {
            const projects = createCocClient(ProjectService, createCocTransport({ baseUrl: front.url }));
            const { repo } = await projects.createRepo({ rootPath: root, name: 'front-ext' });
            const { project } = await projects.createProject({ name: 'front-ext-project', repoIds: [repo!.id] });
            fs.mkdirSync(path.join(front.dataDir, 'plugins'), { recursive: true });
            fs.writeFileSync(path.join(front.dataDir, 'plugins', 'state.json'), JSON.stringify(pluginState));
            repoIds.push(repo!.id, project!.id);
            return (service: string, method: string, request: JsonObject) => post(front.url, `/rpc/coc.v1.${service}/${method}${through(front)}`, json,
                JSON.stringify(request).replaceAll('$REPO', repo!.id).replaceAll('$PROJECT', project!.id));
        }));
        const both = async (method: string, request: JsonObject, service = 'ExtensionService') => {
            const [fromNode, fromRust] = (await Promise.all(sides.map(call => call(service, method, request))))
                // Parsed: Rust keeps no order in the settings' maps.
                .map(answer => ({ request, ...answer, body: JSON.parse(Buffer.from(answer.body, 'base64').toString()) as object }));
            expect(fromRust).toEqual(fromNode);
            if (service === 'ExtensionService') {log.push(loggedAnswer(`${method} ${JSON.stringify(request)}`, fromRust.status, JSON.stringify(fromRust.body), { [dir]: 'DIR', [rust.dataDir]: 'DATA', [repoIds[2]]: 'REPO' }));}
            return fromRust.body as { code?: string; extensions?: JsonObject[]; extension?: JsonObject; llmToolPolicy?: JsonObject };
        };
        const flags = (values: JsonObject) => both('UpdateSettings', { scope: { kind: 'SETTING_SCOPE_KIND_SERVER' }, values }, 'SettingService');
        const tools = { kinds: ['EXTENSION_KIND_LLM_TOOL'], repoId: '$REPO' };
        const update = (paths: string, llmToolPolicy: JsonObject, repoId = '$REPO') => both('UpdateExtension', {
            extension: { kind: 'EXTENSION_KIND_LLM_TOOL', llmToolPolicy }, updateMask: paths, repoId,
        });
        try {
            await flags({ 'plugins.enabled': false });
            expect(await both('ListExtensions', {})).toMatchObject({ code: 'failed_precondition' });
            await flags({ 'plugins.enabled': true, 'kusto.enabled': true });

            expect((await both('ListExtensions', tools)).extensions).toContainEqual(expect.objectContaining({ id: 'tool:kusto_query' }));
            await flags({ 'kusto.enabled': false });
            await both('ListExtensions', tools);
            await update('llmToolPolicy.disabled,llmToolPolicy.approvalRequired', { disabled: ['web_search', 'nope', 'create_bug'], approvalRequired: ['ask_user', 'react', 'web_search', 'web_search'] });
            expect((await both('ListExtensions', tools)).llmToolPolicy).toMatchObject({ approvalRequired: ['web_search'] });
            for (const approvalRequired of [['mcp_call', 'web_search'], ['web_search'], []]) {
                await update('llmToolPolicy.approvalRequired', { approvalRequired });
                await both('GetSettings', { scope: { kind: 'SETTING_SCOPE_KIND_WORKSPACE', id: '$REPO' } }, 'SettingService');
            }
            await update('llmToolPolicy.disabled', { disabled: [] });
            await both('ListExtensions', tools);
            await both('GetSettings', { scope: { kind: 'SETTING_SCOPE_KIND_WORKSPACE', id: '$REPO' } }, 'SettingService');
            await update('llmToolPolicy.disabled', {}, 'gone');
            await update('llmToolPolicy.disabled', {}, '');
            await update('', {});
            await update('enabled', {});
            await both('UpdateExtension', { extension: { id: 'tool:web_search', kind: 'EXTENSION_KIND_LLM_TOOL' }, updateMask: 'enabled', repoId: '$REPO' });
            for (const request of [{ kinds: tools.kinds }, { ...tools, repoId: 'gone' }, { ...tools, kinds: [...tools.kinds, 'EXTENSION_KIND_PLUGIN'] }]) {
                expect(await both('ListExtensions', request)).toHaveProperty('code');
            }
            for (const [id, repoId] of [['tool:web_search', '$REPO'], ['tool:nope', '$REPO'], ['tool:web_search', 'gone'], ['tool:', '$REPO'], ['nothing', '']]) {
                await both('GetExtension', { id, repoId });
            }

            // A project's tools are its own, and those of canvas extensions come and go with their switch.
            const project = { ...tools, repoId: '$PROJECT' };
            const canvas = ['tool:invoke_canvas_action', 'tool:list_canvas_capabilities', 'tool:manage_canvas'];
            const listed = async (request: JsonObject) => (await both('ListExtensions', request)).extensions!.map(e => e.id as string);
            for (const on of [true, false]) {
                await flags({ 'canvasExtensions.enabled': on });
                for (const request of [tools, project]) {expect((await listed(request)).filter(id => canvas.includes(id)).sort()).toEqual(on ? canvas : []);}
                await update('llmToolPolicy.disabled', { disabled: on ? ['manage_canvas', 'ask_user'] : [] }, '$PROJECT');
                expect((await both('ListExtensions', project)).llmToolPolicy?.disabled).toEqual(on ? ['manage_canvas', 'ask_user'] : undefined);
                expect((await both('ListExtensions', tools)).llmToolPolicy?.disabled).toBeUndefined();
            }

            const contexts = [{}, { projectId: 'p1' }, { projectId: 'p1', chatId: 'c1' }, { chatId: 'c1' }, { projectId: 'sandbox-1' }];
            for (const context of contexts) {
                for (const request of [{}, { available: true }, { kinds: ['EXTENSION_KIND_MARKETPLACE'] }, { kinds: ['EXTENSION_KIND_PLUGIN'] }, { kinds: ['EXTENSION_KIND_SKILL', 'EXTENSION_KIND_PLUGIN'] }]) {
                    await both('ListExtensions', { ...context, ...request });
                }
                for (const id of ['plugin:global@coc', 'plugin:git@market', 'plugin:folder@direct', 'plugin:odd@market', 'plugin:gone@market', 'marketplace:market', 'marketplace:gone', 'prompt:read-only-mode']) {
                    await both('GetExtension', { ...context, id });
                }
            }
            expect((await both('ListExtensions', { available: true })).extensions!.map(e => e.id)).toEqual([
                'plugin:global@coc', 'plugin:git@market', 'plugin:folder@direct', 'plugin:in-market@market',
                'plugin:hosted@market', 'plugin:odd@market', 'plugin:near@local', 'marketplace:market', 'marketplace:local',
            ]);
            expectLogged(log);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, 60_000);

    it('shows and changes the plugins that a sandbox came with the same whichever way a call comes', async () => {
        const content = (text: string) => Buffer.from(text).toString('base64');
        const boxed = (id: string, files: Record<string, string>) => ({ id, source: { kind: 'files' as const, files: Object.entries(files).map(([path, text]) => ({ path, content: content(text) })) } });
        for (const front of [node, rust]) {
            for (const [id, globalEnabled] of [['sandbox-on', true], ['sandbox-off', false]] as const) {
                await saveSandboxPluginSnapshot(front.dataDir, id, {
                    globalEnabled, globalDisabledSkills: [], globalSkills: [],
                    plugins: [
                        boxed('boxed@far', { '.claude-plugin/plugin.json': '{"name":"boxed","version":"2.1.0","description":"Came along"}', 'skills/one/SKILL.md': '# One', 'commands/go.md': 'go' }),
                        boxed('plain@far', { 'skills/two/SKILL.md': '# Two' }),
                    ],
                });
            }
        }
        const both = async (method: string, request: JsonObject) => {
            const [fromNode, fromRust] = (await Promise.all([node, rust].map(front => post(front.url, `/rpc/coc.v1.ExtensionService/${method}${through(front)}`, json, JSON.stringify(request)))))
                .map(answer => ({ request, ...answer, body: Buffer.from(answer.body, 'base64').toString() }));
            expect(fromRust).toEqual(fromNode);
            log.push(loggedAnswer(`${method} ${JSON.stringify(request)}`, fromRust.status, fromRust.body, { [rust.dataDir]: 'DATA' }));
            return JSON.parse(fromRust.body) as { code?: string; message?: string; extension?: JsonObject; extensions?: JsonObject[] };
        };
        const kinds = ['EXTENSION_KIND_PLUGIN'];
        const on = { projectId: 'sandbox-on', chatId: 'c-box' };
        const off = { projectId: 'sandbox-off', chatId: 'c-box' };
        const listed = (await both('ListExtensions', { kinds, available: true, ...on })).extensions!;
        expect(listed.map(e => e.id)).toEqual(['plugin:global@coc', 'plugin:boxed@far', 'plugin:plain@far']);
        expect(listed[1]).toMatchObject({ version: '2.1.0', description: 'Came along', skills: ['one'], commands: ['go'], enabled: true });
        await both('ListExtensions', { kinds, projectId: 'sandbox-none' });

        const update = (id: string, field: string, setting: 'ON' | 'OFF' | 'UNSPECIFIED', context: JsonObject) =>
            both('UpdateExtension', { extension: { id, [field]: `EXTENSION_SETTING_${setting}` }, updateMask: field, ...context });
        expect(await update('plugin:boxed@far', 'projectSetting', 'OFF', on)).toMatchObject({ extension: { projectSetting: 'EXTENSION_SETTING_OFF' } });
        expect(await update('plugin:boxed@far', 'chatSetting', 'ON', on)).toMatchObject({ extension: { enabled: true } });
        expect(await update('plugin:global@coc', 'projectSetting', 'OFF', off)).toHaveProperty('extension');
        expect(await update('plugin:global@coc', 'projectSetting', 'ON', off)).toMatchObject({ message: 'Global skills were disabled by the origin' });
        expect(await update('plugin:plain@far', 'globalSetting', 'OFF', on)).toMatchObject({ message: 'A remote sandbox cannot change the origin global setting' });
        expect(await update('plugin:gone@far', 'projectSetting', 'OFF', on)).toMatchObject({ code: 'not_found' });
        for (const context of [on, off, { projectId: 'sandbox-on' }]) {
            for (const id of ['plugin:global@coc', 'plugin:boxed@far', 'plugin:plain@far', 'plugin:gone@far']) {await both('GetExtension', { id, ...context });}
        }
        expect((await both('GetExtension', { id: 'plugin:global@coc', ...off })).extension).not.toHaveProperty('enabled');
        expectLogged(log);
    }, 60_000);

    it('installs, updates and deletes plugins the same whichever way a call comes, and refuses an account that is not signed in', async () => {
        const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-plugins-')));
        const plugin = (folder: string, manifest: JsonObject) => {
            fs.mkdirSync(path.join(folder, 'commands'), { recursive: true });
            fs.mkdirSync(path.join(folder, '.claude-plugin'), { recursive: true });
            fs.writeFileSync(path.join(folder, 'commands', 'go.md'), 'go');
            fs.writeFileSync(path.join(folder, '.claude-plugin', 'plugin.json'), JSON.stringify(manifest));
        };
        const market = path.join(dir, 'market');
        plugin(path.join(market, 'near'), { name: 'near', version: '1.2.3', description: 'Near one', homepage: 'https://example.com/near' });
        plugin(path.join(market, 'far'), { name: 'far' });
        plugin(path.join(dir, 'solo'), { name: 'solo' });
        fs.writeFileSync(path.join(market, 'marketplace.json'), JSON.stringify({
            name: 'shop', plugins: [{ name: 'near', source: './near', category: 'tools' }, { name: 'far', source: './far', version: '9' }],
        }));
        const stateOf = (front: RustFront) => fs.readFileSync(path.join(front.dataDir, 'plugins', 'state.json'), 'utf-8').replace(/"\d{4}-\d\d-\d\dT[^"]+"/g, '"<TIME>"');
        const both = async (method: string, request: JsonObject, service = 'ExtensionService') => {
            const [fromNode, fromRust] = (await Promise.all([node, rust].map(front => post(front.url, `/rpc/coc.v1.${service}/${method}${through(front)}`, json, JSON.stringify(request)))))
                .map(answer => ({ request, ...answer, body: Buffer.from(answer.body, 'base64').toString().replace(/"updatedAt":"[^"]+"/g, '"updatedAt":"<TIME>"') }));
            expect(fromRust).toEqual(fromNode);
            expect(stateOf(rust)).toBe(stateOf(node));
            log.push(loggedAnswer(`${method} ${JSON.stringify(request)}`, fromRust.status, fromRust.body, { [dir]: 'DIR', [rust.dataDir]: 'DATA' }));
            return JSON.parse(fromRust.body) as { code?: string; message?: string; extension?: JsonObject; extensions?: JsonObject[] };
        };
        const flag = (enabled: boolean) => Promise.all([node, rust].map(front => post(front.url, '/rpc/coc.v1.SettingService/UpdateSettings', json,
            JSON.stringify({ scope: { kind: 'SETTING_SCOPE_KIND_SERVER' }, values: { 'plugins.enabled': enabled } }))));
        const install = (kind: string, source: string) => both('InstallExtension', { kind: `EXTENSION_KIND_${kind}`, source });
        const update = (extension: JsonObject, updateMask: string, context: JsonObject = {}) => both('UpdateExtension', { extension, updateMask, ...context });
        const remove = (id: string, options: JsonObject = {}) => both('DeleteExtension', { id, ...options });
        try {
            for (const front of [node, rust]) {
                fs.mkdirSync(path.join(front.dataDir, 'plugins'), { recursive: true });
                fs.writeFileSync(path.join(front.dataDir, 'plugins', 'state.json'), '{}');
            }
            await flag(false);
            expect(await install('PLUGIN', path.join(dir, 'solo'))).toMatchObject({ code: 'failed_precondition' });
            await flag(true);

            expect(await install('MARKETPLACE', ` ${market} `)).toMatchObject({ extension: { id: 'marketplace:shop', pluginCount: 2 } });
            expect(await install('MARKETPLACE', 'shop')).toMatchObject({ extension: { id: 'marketplace:shop' } });
            expect(await install('MARKETPLACE', market)).toMatchObject({ code: 'invalid_argument' });
            expect(await both('GetExtension', { id: 'plugin:near@shop' })).toMatchObject({ extension: { version: '1.2.3', commands: ['go'] } });
            expect(await install('PLUGIN', 'near@shop')).toMatchObject({ extension: { id: 'plugin:near@shop', installed: true } });
            expect(await install('PLUGIN', 'near@shop')).toMatchObject({ extension: { id: 'plugin:near@shop' } });
            expect(await install('PLUGIN', path.join(dir, 'solo'))).toMatchObject({ extension: { id: 'plugin:solo@direct' } });
            for (const source of ['', 'gone@shop', 'near@gone', path.join(dir, 'missing'), 'a b c']) {
                expect(await install('PLUGIN', source)).toHaveProperty('code');
                expect(await install('MARKETPLACE', source)).toHaveProperty('code');
            }
            expect((await both('ListExtensions', { checkUpdates: true, available: true })).extensions).toHaveLength(5);

            const near = { id: 'plugin:near@shop', globalSetting: 'EXTENSION_SETTING_OFF', projectSetting: 'EXTENSION_SETTING_ON', chatSetting: 'EXTENSION_SETTING_OFF' };
            expect(await update(near, 'globalSetting,projectSetting,chatSetting', { projectId: 'p1', chatId: 'c1' })).toMatchObject({ extension: { projectSetting: 'EXTENSION_SETTING_ON' } });
            await update({ id: near.id }, 'globalSetting');
            await update({ id: 'plugin:global@coc', chatSetting: 'EXTENSION_SETTING_OFF' }, 'chatSetting', { chatId: 'c1' });
            await update({ id: 'marketplace:shop', autoUpdate: 'EXTENSION_SETTING_ON' }, 'autoUpdate');
            await update({ id: 'marketplace:shop' }, 'autoUpdate');
            await update({ autoUpdate: 'EXTENSION_SETTING_ON' }, 'autoUpdate');
            for (const [extension, mask] of [
                [{}, 'autoUpdate'], [{}, ''], [near, ''], [near, 'name'], [near, 'autoUpdate'], [near, 'projectSetting'], [near, 'chatSetting'],
                [{ id: 'marketplace:shop' }, 'globalSetting'], [{ id: 'marketplace:gone' }, 'autoUpdate'], [{ id: 'plugin:gone@shop' }, 'globalSetting'], [{ id: 'odd' }, 'name'],
            ] as [JsonObject, string][]) {
                expect(await update(extension, mask)).toHaveProperty('code');
            }

            for (const id of ['plugin:global@coc', 'plugin:gone@shop', 'marketplace:shop', 'marketplace:gone', 'odd']) {
                expect(await remove(id)).toHaveProperty('code');
            }
            await remove('plugin:solo@direct', { deleteData: true });
            await remove('marketplace:shop', { force: true });
            expect((await both('ListExtensions', {})).extensions!.map(e => e.id)).toEqual(['plugin:global@coc']);

            // The account chosen for the host is not connected: nothing is asked of GitHub.
            for (const front of [node, rust]) {
                fs.writeFileSync(path.join(front.dataDir, 'accounts.json'), '{"version":1,"accounts":[],"defaults":{"github.com":"octo"}}');
            }
            const refused = await install('PLUGIN', 'acme/private');
            expect(refused).toMatchObject({ code: 'failed_precondition' });
            expect(refused.message).toContain('"octo" (default), which is not signed in');
            expectLogged(log);
        } finally {
            for (const front of [node, rust]) {fs.rmSync(path.join(front.dataDir, 'accounts.json'), { force: true });}
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, 60_000);
});
