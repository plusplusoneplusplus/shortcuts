/**
 * Web page comments (`CommentService`, `kind=page`) must be the same whoever
 * serves them. Three fronts get the same raw HTTP requests: Node owns the
 * store and the service (today's default), coc-server owns the store and Node
 * calls it, and coc-server owns both. Reads of the same stored files must
 * match byte for byte; writes, whose ids and times differ, must match once
 * those are named, in the answers and in the files.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fromBinary, fromJsonString, toBinary, toJsonString, type DescMessage, type MessageShape } from '@bufbuild/protobuf';
import {
    CommentService, CreateCommentResponseSchema, encodeCommentId, GetCommentResponseSchema, ListCommentsResponseSchema, UpdateCommentResponseSchema,
} from '@plusplusoneplusplus/coc-api';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

type Method = keyof typeof CommentService.method;
interface Answer { status: number; type?: string; encoding?: string; body: Buffer }

function post(baseUrl: string, method: Method, body: Buffer | string, headers: Record<string, string>): Promise<Answer> {
    const url = new URL(`/rpc/coc.v1.CommentService/${CommentService.method[method].name}`, baseUrl);
    return new Promise((resolve, reject) => {
        const req = http.request(url, { method: 'POST', headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) } }, res => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => resolve({
                status: res.statusCode ?? 0, type: res.headers['content-type'], encoding: res.headers['content-encoding'], body: Buffer.concat(chunks),
            }));
        });
        req.on('error', reject);
        req.end(body);
    });
}

const WS = 'group-page-comments';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const STORED = [
    {
        id: 'c1', number: 1, comment: 'Wider "please" \u2028 é 😀 </script>', status: 'open',
        // Keys in no order, an integer-like key, a cut emoji, and every JSON type.
        selection: { type: 'selection', z: null, a: [1, -2.5, 1e21, 1e-7, true, [], {}, ['x', null]], 7: 'seven', cut: '\ud83d', '': '' },
        hasImage: true, createdAt: '2026-03-01T10:00:00.000Z', updatedAt: '2026-03-01T10:00:00.120Z',
        replies: [
            { id: 'r1', author: 'You', text: 'and\nmobile?', createdAt: '2026-03-01T10:01:02.003Z' },
            { id: 'r2', author: 'AI', isAI: true, text: 'Done', createdAt: '2026-03-01T10:01:02.003Z', updatedAt: '2026-03-01T10:01:03.000Z' },
        ],
    },
    { id: 'c2', number: null, comment: 'x', status: 'fixed', hasImage: false, updatedAt: '', replies: [] },
    { id: 'c3' },
];

describe.skipIf(why !== undefined)(`Rust front page comments${why ? ` [skipped: ${why}]` : ''}`, () => {
    let fronts: RustFront[] = [];
    beforeAll(async () => {
        fronts = await Promise.all([
            { COC_STORE_OWNER_COMMENTS: 'node', COC_SERVICE_OWNER_COMMENT_SERVICE: 'node' },
            { COC_STORE_OWNER_COMMENTS: 'server', COC_SERVICE_OWNER_COMMENT_SERVICE: 'node' },
            { COC_STORE_OWNER_COMMENTS: 'server', COC_SERVICE_OWNER_COMMENT_SERVICE: 'server' },
        ].map(env => startRustFront('127.0.0.1', env)));
        for (const front of fronts) {
            const dir = path.join(front.dataDir, 'repos', WS, 'page-comments');
            fs.mkdirSync(path.join(dir, 'stored'), { recursive: true });
            // Without the empty updatedAt, which only Node reads.
            fs.writeFileSync(path.join(dir, 'stored.json'), JSON.stringify([STORED[0], { ...STORED[1], updatedAt: undefined }, STORED[2]], null, 2));
            fs.writeFileSync(path.join(dir, 'stored', 'c1.png'), PNG);
            fs.writeFileSync(path.join(dir, 'odd.json'), JSON.stringify(STORED));
            fs.writeFileSync(path.join(dir, 'broken.json'), '{');
        }
    }, 180_000);
    afterAll(async () => { await Promise.all(fronts.map(front => front.close())); });

    const json = { 'content-type': 'application/json' };
    const id = (commentId: string, replyId?: string, over: object = {}) =>
        encodeCommentId({ workspaceId: WS, kind: 'page', key: 'stored', params: {}, commentId, replyId, ...over });
    const target = (over: object = {}) => ({ projectId: WS, kind: 'page', key: 'stored', ...over });

    /** The request in both codecs; one that is not a message goes out as JSON only. */
    async function everywhere(method: Method, request: object, headers: Record<string, string> = {}): Promise<Answer[][]> {
        const input = CommentService.method[method].input as DescMessage;
        const proto = Buffer.from(toBinary(input, fromJsonString(input, JSON.stringify(request))));
        const answers: Answer[][] = [];
        for (const front of fronts) {
            answers.push([
                await post(front.url, method, JSON.stringify(request), { ...json, ...headers }),
                await post(front.url, method, proto, { 'content-type': 'application/proto', ...headers }),
            ]);
        }
        return answers;
    }

    it('reads the same bytes', async () => {
        const reads: Array<[Method, object, number]> = [
            ['listComments', { target: target() }, 200],
            ['listComments', { target: target({ key: 'none' }) }, 200],
            ['listComments', { target: target({ key: 'odd' }) }, 200],
            ['listComments', { target: target({ key: 'broken' }) }, 500],
            ['listComments', { target: target({ params: { b: '1', a: '2' } }) }, 200],
            ['listComments', { target: target({ key: undefined }) }, 400],
            ['listComments', { target: target({ key: '../x' }) }, 400],
            ['listComments', { target: target({ projectId: 'a/b' }) }, 400],
            ['listComments', { target: target({ projectId: undefined }) }, 400],
            ['listComments', { target: target({ kind: undefined }) }, 400],
            ['listComments', { target: target({ kind: 'nope' }) }, 400],
            ['listComments', { target: target(), view: 'COMMENT_VIEW_COUNTS' }, 400],
            ['listComments', { target: target({ key: '../x' }), view: 'COMMENT_VIEW_TOTALS' }, 400],
            ['listComments', {}, 400],
            ['getComment', { id: id('c1') }, 200],
            ['getComment', { id: id('c1', 'r2') }, 200],
            ['getComment', { id: id('c1', 'r9') }, 404],
            ['getComment', { id: id('c2') }, 200],
            ['getComment', { id: id('c3') }, 200],
            ['getComment', { id: id('c9') }, 404],
            ['getComment', { id: id('c1', undefined, { key: '' }) }, 400],
            ['getComment', { id: id('c1', undefined, { workspaceId: 'a b' }) }, 400],
            ['getComment', { id: 'nope' }, 400],
            ['getComment', {}, 400],
        ];
        for (const [method, request, status] of reads) {
            const [first, ...others] = await everywhere(method, request);
            const name = `${method} ${JSON.stringify(request)}`;
            expect(first.map(a => a.status), name).toEqual([status, status]);
            if (status >= 500) {
                // A failure: the same status and code everywhere, but the
                // Rust service words its own error, naming what failed
                // (a failure is never handed to Node, see coc-server's services.rs).
                const code = (a: Answer) => (JSON.parse(a.body.toString()) as { code?: string }).code;
                for (const other of others) {
                    expect(other.map(a => [a.status, a.type, code(a)]), name).toEqual(first.map(a => [a.status, a.type, code(a)]));
                }
                const rust = JSON.parse(others[others.length - 1][0].body.toString()) as { message?: string };
                expect(rust.message, name).toMatch(/^reading the comments failed: /);
                continue;
            }
            for (const other of others) {expect(other, name).toEqual(first);}
        }
    }, 120_000);

    it('compresses the same answers', async () => {
        for (const accept of ['gzip', 'br, gzip', 'identity']) {
            const [first, ...others] = await everywhere('listComments', { target: target() }, { 'accept-encoding': accept });
            // Two gzip implementations need not agree on bytes; the plain bytes are compared above.
            for (const other of others) {
                expect(other.map(a => [a.status, a.type, a.encoding]), accept).toEqual(first.map(a => [a.status, a.type, a.encoding]));
            }
        }
    }, 60_000);

    const selection = {
        kind: 'element', extra: 1, rect: { height: 4, width: 3, y: 2, x: 1.5 },
        page: { viewport: { devicePixelRatio: 2, width: 800, height: 600 }, title: 'T', url: 'http://localhost:5173/' },
        element: { selector: '#a', tag: 'b', text: `${'x'.repeat(499)}😀`, classes: ['p', 'q'], outerHTML: '<b id="a">' },
    };

    /** `text` with random ids and times named in order of appearance. */
    function named(text: string): string {
        const seen = new Map<string, string>();
        const name = (value: string) => seen.get(value) ?? (seen.set(value, `#${seen.size}`), seen.get(value)!);
        return text
            .replace(/"((?:id|parentId))":\s*"([A-Za-z0-9_-]{60,})"/g, (_all, key: string, value: string) => `"${key}":${Buffer.from(value, 'base64url').toString()}`)
            .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, name)
            .replace(/20\d\d-\d\d-\d\dT[\d:.]+Z/g, 'TIME');
    }

    it('writes the same comments', async () => {
        const run = async (front: RustFront, key: string, proto: boolean): Promise<string[]> => {
            const log: string[] = [];
            const file = path.join(front.dataDir, 'repos', WS, 'page-comments', `${key}.json`);
            const call = async <O extends DescMessage>(method: Method, output: O | undefined, request: object): Promise<MessageShape<O> | undefined> => {
                const input = CommentService.method[method].input as DescMessage;
                const answer = await post(front.url, method,
                    proto ? Buffer.from(toBinary(input, fromJsonString(input, JSON.stringify(request)))) : JSON.stringify(request),
                    proto ? { 'content-type': 'application/proto' } : json);
                const message = answer.status === 200 && output ? CommentService.method[method].output as unknown as O : undefined;
                const decoded = message && (proto ? fromBinary(message, answer.body) : fromJsonString(message, answer.body.toString()));
                // The raw JSON, so its key order counts; a proto answer as JSON, whose order follows the wire.
                const text = decoded && proto ? toJsonString(message, decoded) : answer.body.toString();
                const stored = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : 'none';
                log.push(`${method} ${answer.status} ${answer.type}\n${named(text)}\n${named(stored)}`);
                return decoded;
            };
            const at = target({ key });
            const image = `data:image/png;base64,${PNG.toString('base64')}`;
            const first = (await call('createComment', CreateCommentResponseSchema, { target: at, data: { comment: ' One ', selection, image, scroll: { y: 2, x: 1 } } }))!.comment!;
            const second = (await call('createComment', CreateCommentResponseSchema, { target: at, data: { comment: 'Two', selection: { ...selection, kind: 'area' } } }))!.comment!;
            await call('getComment', GetCommentResponseSchema, { id: first.id });
            await call('createComment', undefined, { target: at, data: { comment: ' ' } });
            await call('createComment', undefined, { target: at });
            await call('createComment', undefined, { target: target({ key: undefined }), data: { comment: 'x', selection } });
            await call('createComment', undefined, { target: target({ key: 'a.b' }), data: {} });
            await call('createComment', undefined, { target: at, askAi: true });

            const reply = (await call('createComment', CreateCommentResponseSchema, { parentId: first.id, data: { text: ' why? ', author: 'You' } }))!.comment!;
            await call('createComment', CreateCommentResponseSchema, { parentId: first.id, data: { text: 'bot', isAI: true } });
            await call('createComment', CreateCommentResponseSchema, { parentId: second.id, data: { text: 'odd author', author: { b: 1, a: 2 } } });
            await call('createComment', undefined, { parentId: first.id, data: { author: 'You' } });
            await call('createComment', undefined, { parentId: reply.id, data: { text: 'x' } });
            await call('updateComment', UpdateCommentResponseSchema, { comment: { id: reply.id, text: 'why not?' }, updateMask: 'text' });
            await call('updateComment', undefined, { comment: { id: reply.id, text: ' ' }, updateMask: 'text' });
            await call('updateComment', undefined, { comment: { id: reply.id, text: 'x' }, updateMask: 'data' });

            await call('updateComment', UpdateCommentResponseSchema, { comment: { id: first.id, data: { status: 'fixed', number: 9, id: 'no', comment: ' Uno ' } }, updateMask: 'data' });
            // The user answers a fixed comment, which opens it again.
            await call('createComment', CreateCommentResponseSchema, { parentId: first.id, data: { text: 'not yet' } });
            await call('updateComment', UpdateCommentResponseSchema, { comment: { id: first.id, data: { status: 'resolved' } }, updateMask: 'data.status' });
            await call('updateComment', undefined, { comment: { id: first.id }, updateMask: 'data.comment' });
            await call('updateComment', undefined, { comment: { id: first.id, data: { status: 'nope' } }, updateMask: 'data' });
            await call('updateComment', undefined, { comment: { id: first.id }, updateMask: 'data.replies' });
            await call('updateComment', undefined, { comment: { id: first.id }, updateMask: 'text' });
            await call('updateComment', undefined, { comment: { id: first.id } });
            await call('updateComment', undefined, { updateMask: 'data' });
            await call('resolveComments', undefined, { target: at, data: { commentIds: 'x' } });

            await call('deleteComment', undefined, { id: reply.id });
            await call('deleteComment', undefined, { id: reply.id });
            await call('deleteComment', undefined, { id: first.id });
            await call('deleteComment', undefined, { id: first.id });
            await call('listComments', ListCommentsResponseSchema, { target: at });
            log.push(fs.readdirSync(path.join(path.dirname(file), key)).join());
            return log;
        };
        for (const proto of [false, true]) {
            const key = proto ? 'proto' : 'json';
            const [expected, ...others] = await Promise.all(fronts.map(front => run(front, key, proto)));
            expect(expected[0]).toMatch(/^createComment 200/);
            for (const other of others) {expect(other).toEqual(expected);}
        }
    }, 120_000);

    it('answers the same when one comment is edited many times at once', async () => {
        for (const front of fronts) {
            const made = await post(front.url, 'createComment', JSON.stringify({ target: target({ key: 'busy' }), data: { comment: 'x', selection } }), json);
            const parentId = fromJsonString(CreateCommentResponseSchema, made.body.toString()).comment!.id;
            await Promise.all(Array.from({ length: 20 }, (_, i) => post(front.url, 'createComment', JSON.stringify({ parentId, data: { text: `r${i}` } }), json)));
            const got = await post(front.url, 'getComment', JSON.stringify({ id: parentId }), json);
            expect(fromJsonString(GetCommentResponseSchema, got.body.toString()).comment!.replies).toHaveLength(20);
        }
    }, 60_000);
});
