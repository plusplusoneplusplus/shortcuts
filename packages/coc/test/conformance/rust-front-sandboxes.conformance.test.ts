/**
 * The SandboxService reads coc-server answers (the Admin overview, full
 * sandboxes, and the checks Node makes first) must be what Node answers, byte for byte. The
 * sandbox records and their chats are written to the database both share;
 * the same request with `?node` is left to Node. Requests coc-server leaves
 * to Node must reach it. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as http from 'http';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import { fromBinary, fromJson, fromJsonString, toBinary, toJsonString } from '@bufbuild/protobuf';
import { createCocClient, createCocTransport, SandboxService, SettingScopeKind, SettingService } from '@plusplusoneplusplus/coc-api';
import { DocumentCollection, createRepoGroup } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { CanvasStore } from '../../src/server/canvas/canvas-store';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

type Method = keyof typeof SandboxService.method;
type Loose = Record<string, unknown>;
interface Answer { status: number; type?: string; body: Buffer; byFront: boolean }

function post(baseUrl: string, method: Method, request: object, { proto = false, node = false } = {}): Promise<Answer> {
    const { input, name } = SandboxService.method[method];
    const text = JSON.stringify(request);
    const body = proto ? Buffer.from(toBinary(input, fromJsonString(input, text))) : Buffer.from(text);
    const url = new URL(`/rpc/${SandboxService.typeName}/${name}${node ? '?node' : ''}`, baseUrl);
    return new Promise((resolve, reject) => {
        const req = http.request(url, {
            method: 'POST', headers: { 'content-type': `application/${proto ? 'proto' : 'json'}`, 'content-length': body.length },
        }, res => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
                // coc-server writes the type before the length, Node after it.
                const names = res.rawHeaders.map(header => header.toLowerCase());
                resolve({ status: res.statusCode ?? 0, type: res.headers['content-type'], body: Buffer.concat(chunks), byFront: names.indexOf('content-type') < names.indexOf('content-length') });
            });
        });
        req.on('error', reject);
        req.end(body);
    });
}

const T0 = Date.UTC(2026, 0, 2, 3, 4, 5, 67);
const iso = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
const at = (seconds: number) => new Date(T0 + seconds * 1000);

const repo = (name: string, over: Loose = {}) => ({ url: `https://github.com/o/${name}`, name, path: `/s/${name}`, readOnly: false, ...over });

/** One sandbox for each thing a record can carry. */
const RECORDS: Record<string, Loose> = {
    plain: {},
    local: { local: true, origin: { server: 'me', project: 'PROJECT' } },
    localGone: { local: true, origin: { server: 'me', project: 'group-none' } },
    remote: { origin: { server: 'srv-a', project: 'p1', instructions: 'Be nice' } },
    serverOnly: { origin: { server: 'srv-b' } },
    parked: { status: 'parked', parkedAt: iso(5), updatedAt: iso(90), keptBranches: ['coc/x'] },
    preparing: { status: 'preparing', startup: { steps: [{ step: 'slot', ms: 1.5 }, { step: 'clone', repo: 'app', ms: 2000.4 }], totalMs: 0 } },
    failed: { status: 'failed', error: 'clone failed', startup: { steps: [{ step: 'setup', repo: 'app', ms: 3, failed: true }], totalMs: 12.5 } },
    removed: { status: 'removed' },
    odd: { status: 'unknown', sizeBytes: -5, createdAt: 'not a date', updatedAt: '2026-01-02T03:04:05Z', title: 'Wörld 😀 </script>' },
    prs: { repos: [repo('app', { pullRequest: { url: 'https://github.com/o/app/pull/12', id: 12, state: 'merged' } }), repo('lib', { pullRequest: { url: 'https://example.com/x' } }), repo('docs')], available: [{ name: 'more', url: 'u' }, { name: 'other', url: 'v' }] },
    noWorkspace: { workspaceId: undefined },
    full: {
        local: true, origin: { server: 'me' }, environmentId: 'env-1', requestId: 'req-1', unpushedCommits: 3,
        repos: [
            repo('app', { baseRef: 'main', baseSha: 'abc', copied: ['.env', 'a/b'], setup: { command: 'npm ci', ok: true }, pullRequest: { url: 'https://github.com/o/app/pull/9', id: 9, state: 'draft', stateAt: iso(9) } }),
            repo('lib', { readOnly: true, setup: { command: 'make', ok: false, output: 'no rule' } }),
        ],
        available: [{ name: 'more', url: 'u', readOnly: true, baseRef: 'dev', setupCommand: 'x' }],
    },
};

const ended = { status: 'completed', endTime: at(50), lastEventAt: at(50) };
const question = (batchId: string, over: Loose = {}) => ({ questionId: `q-${batchId}`, turnIndex: 0, question: '?', type: 'text', batchId, ...over });

/** One chat for each thing a sandbox chat row shows. */
const CHATS: Record<string, Loose> = {
    bare: {},
    finished: { ...ended, title: 'Generated', parentProcessId: 'bare' },
    custom: { ...ended, customTitle: 'Mine', title: 'Not this' },
    running: { status: 'running', lastEventAt: at(70) },
    asking: { status: 'running', pendingAskUser: [question('b1'), question('b2'), question('b1')] },
    posted: { ...ended, pendingAskUser: [question('b3', { detached: true })] },
    leftover: { ...ended, pendingAskUser: [question('b4')] },
    deciding: { ...ended, decisions: [{ id: 'd1', question: 'Which?', options: [{ label: 'A' }], state: 'open', createdAt: iso(5) }, { id: 'd2', question: 'Allowed?', kind: 'not-authorized', options: [], state: 'open', createdAt: iso(6) }] },
    resolved: { ...ended, metadata: { threadResolution: { resolved: true, at: iso(60) } } },
    movedOn: { ...ended, lastEventAt: at(90), metadata: { threadResolution: { resolved: true, at: iso(60) } } },
    restarted: { ...ended, status: 'failed', metadata: { restartResume: { wakeupId: 'w', firesAt: iso(600), attempt: 1 } } },
    superseded: { ...ended, status: 'cancelled', metadata: { restartedAs: { processId: 'x' } } },
    usageLimit: { ...ended, status: 'failed', metadata: { usageLimitRetry: { wakeupId: 'w', firesAt: iso(500), resetsAt: iso(480), attempt: 2, provider: 'claude' } } },
};

const said = (content: string, over: Loose = {}) => ({ role: 'assistant', content, timeline: [], ...over });
const asked = (content: string, over: Loose = {}) => ({ role: 'user', content, timeline: [], ...over });
const tool = (name: string, result = '') => ({ type: 'tool-complete', timestamp: at(1), toolCall: { id: `t-${name}`, name, status: 'completed', args: {}, result, startTime: at(1) } });
const note = (content: string) => ({ type: 'content', timestamp: at(1), content });

/** One conversation for each way a chat's row finds its latest reply. */
const TURNS: Record<string, Loose[]> = {
    plain: [asked('Go'), said('**Done**, see `x`.')],
    afterTools: [asked('Go'), said('Looking. All set 😀', { timeline: [note('Looking.'), tool('bash'), note('All set 😀')] })],
    endsOnTool: [asked('Go'), said('Looking.', { timeline: [note('Looking.'), tool('bash')] })],
    completed: [asked('Go'), said('Hm', { timeline: [note('Hm'), tool('task_complete', 'The summary')] })],
    unanswered: [asked('Go'), said('First answer'), asked('And?')],
    steered: [asked('Go'), said('First'), asked('Also', { steered: true })],
    farBack: [asked('Go'), said('The answer'), ...Array.from({ length: 9 }, (_, n) => said(`note ${n}`, { displayOnly: true }))],
    onlyNotes: [asked('Go'), ...Array.from({ length: 5 }, (_, n) => said(`note ${n}`, { displayOnly: true }))],
    long: [asked('Go'), said('word '.repeat(200))],
    empty: [],
};

describe.skipIf(why !== undefined)(`Rust front sandboxes${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let store: SqliteProcessStore;
    let records: DocumentCollection<Loose>;

    /** Both answers to a request, in both encodings, must match; answers the JSON one. */
    /** `live` names top-level fields that change between two reads (free disk bytes, machine load); they are left out of the comparison. */
    async function same(method: Method, request: object, byFront = true, live: readonly string[] = []): Promise<Loose> {
        const { output } = SandboxService.method[method];
        let answer: Answer | undefined;
        for (const proto of [true, false]) {
            const [ours, node] = await Promise.all([post(front.url, method, request, { proto }), post(front.url, method, request, { proto, node: true })]);
            const text = ({ status, body }: Answer) => proto && status === 200 ? toJsonString(output, fromBinary(output, body), { prettySpaces: 1 }) : body.toString();
            const steady = (answer: Answer) => {
                if (live.length === 0 || answer.status !== 200) {return text(answer);}
                const json = JSON.parse(text(answer)) as Loose;
                for (const field of live) {delete json[field];}
                return json;
            };
            const shown = (answer: Answer) => ({ status: answer.status, type: answer.type, text: steady(answer) });
            expect(shown(ours), `${method} ${JSON.stringify(request)}`).toEqual(shown(node));
            if (proto && live.length === 0) {expect(ours.body.equals(node.body), `${method} ${JSON.stringify(request)}: the same bytes`).toBe(true);}
            if (node.body.length > 0) {expect([ours.byFront, node.byFront], `answered by coc-server: ${method} ${JSON.stringify(request)}`).toEqual([byFront, false]);}
            answer = ours;
        }
        return JSON.parse(answer!.body.toString()) as Loose;
    }

    function put(id: string, over: Loose, project: string) {
        const record = {
            id, title: `Sandbox ${id}`, status: 'ready', branch: `coc/${id}`, workspaceId: `sandbox-${id}`, rootPath: `/nowhere/${id}`,
            repos: [repo('app')], createdAt: iso(1), updatedAt: iso(2), sizeBytes: 1024.6, ...over,
        } as Loose;
        const origin = record.origin as Loose | undefined;
        if (origin?.project === 'PROJECT') {record.origin = { ...origin, project };}
        records.put('_server', id, JSON.parse(JSON.stringify(record)) as Loose);
    }

    async function add(id: string, workspaceId: string, { metadata, ...fields }: Loose, turns: Loose[] = [asked('Hi')]) {
        await store.addProcess({
            id, type: 'chat', promptPreview: `Prompt of ${id}`, fullPrompt: id, status: 'completed', startTime: at(0), ...fields,
            metadata: { type: 'chat', workspaceId, ...metadata as object },
            conversationTurns: turns.map((turn, turnIndex) => ({ ...turn, turnIndex, timestamp: at(turnIndex) })),
        } as unknown as AIProcess);
    }

    /** Hosting for other servers, as Admin > Sandboxes switches it. */
    const host = (on: boolean) => createCocClient(SettingService, createCocTransport({ baseUrl: front.url }))
        .updateSettings({ scope: { kind: SettingScopeKind.SERVER }, values: { 'sandboxes.hostEnabled': fromJson(ValueSchema, on) } });

    let project: string;
    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', {
            COC_STORE_OWNER_SQLITE: 'server', COC_SERVICE_OWNER_SANDBOX_SERVICE: 'server',
            ...(process.env.COC_CONFORMANCE_OWNERS === 'all' ? {} : { COC_STORE_OWNER_SANDBOXES: 'node' }),
        });
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        records = new DocumentCollection<Loose>(store.getDatabase(), 'sandboxes');
        project = (await createRepoGroup(front.dataDir, store, { name: 'Sandboxed', members: [] })).id;
    }, 180_000);
    afterAll(async () => {
        store?.close();
        await front?.close();
    });

    it('lists no sandboxes the same', async () => {
        expect(await same('listSandboxes', {})).toEqual({});
    });

    it('answers the checks Node makes first the same', async () => {
        for (const id of ['', '../x', 'a-b', 'é']) {
            await same('getSandbox', { id });
            await same('getSandbox', { id, closeCheck: true });
        }
        await same('listSandboxThreads', {});
    });

    it('lists the same overview', async () => {
        for (const [id, over] of Object.entries(RECORDS)) {put(id, over, project);}
        for (const [id, chat] of Object.entries(CHATS)) {
            await add(`remote-${id}`, 'sandbox-remote', chat);
            await add(`local-${id}`, 'sandbox-local', chat);
        }
        await add('other', 'ws-repo', ended);
        const { sandboxes } = await same('listSandboxes', {}) as { sandboxes: Array<Loose & { id: string; chats?: unknown[] }> };
        const ids = sandboxes.map(s => s.id);
        expect(ids).not.toContain('removed');
        expect(ids).toHaveLength(Object.keys(RECORDS).length - 1);
        expect(sandboxes.find(s => s.id === 'local')).toMatchObject({ projectName: 'Sandboxed' });
        expect(sandboxes.find(s => s.id === 'remote')?.chats).toHaveLength(Object.keys(CHATS).length);
        // Without a workspace id Node reads every chat.
        expect(sandboxes.find(s => s.id === 'noWorkspace')?.chats?.length).toBeGreaterThan(Object.keys(CHATS).length);
    });

    it('lists the same when records and chats are put together at random', async () => {
        let seed = 11;
        const next = (n: number) => {
            seed = (seed * 1103515245 + 12345) % 2147483648;
            return Math.floor(seed / 65536) % n;
        };
        const overs = Object.values(RECORDS);
        const chats = Object.values(CHATS);
        for (let n = 0; n < 60; n++) {
            const parts = Array.from({ length: 1 + next(3) }, () => overs[next(overs.length)]);
            put(`random${n}`, { ...Object.assign({}, ...parts) as Loose, updatedAt: iso(next(200)), createdAt: iso(next(200)) }, project);
            for (let c = next(4); c > 0; c--) {
                const chat = chats[next(chats.length)];
                await add(`random${n}-${c}`, `sandbox-random${n}`, { ...chat, lastEventAt: next(3) ? at(next(300)) : undefined });
            }
        }
        await same('listSandboxes', {});
    }, 60_000);

    it('reads full sandboxes the same, with each chat\'s latest reply, first chat and artifacts', async () => {
        const first = new DocumentCollection<Loose>(store.getDatabase(), 'sandbox-first-chats');
        first.put('_server', 'remote', { sandboxId: 'remote', state: 'started', processId: 'remote-bare', queuedAt: iso(3) });
        first.put('_server', 'preparing', { sandboxId: 'preparing', state: 'pending', request: { content: 'secret words' } });
        first.put('_server', 'failed', { sandboxId: 'failed', state: 'failed', error: 'clone failed' });
        for (const [id, turns] of Object.entries(TURNS)) {
            await add(`full-${id}`, 'sandbox-full', ended, turns);
            await add(`full-${id}-running`, 'sandbox-full', { status: 'running', lastEventAt: at(70), metadata: { liveStatus: { text: `Working on ${id}` } } }, turns);
        }
        await add('full-quiet', 'sandbox-full', { status: 'running' });
        const canvases = new CanvasStore(front.dataDir);
        for (const [n, over] of ([{ type: 'markdown' }, { type: 'code', language: 'svg' }, { type: 'code', language: 'ts' }, { type: 'markdown', processId: undefined }] as const).entries()) {
            canvases.createCanvas({ workspaceId: 'sandbox-full', title: `Artifact ${n}`, content: 'x', processId: 'full-plain', ...over });
        }
        const chats = ((await same('getSandbox', { id: 'full' })).sandbox as { chats: Array<Loose & { chatId: string }> }).chats;
        const chat = (id: string) => chats.find(c => c.chatId === `full-${id}`);
        expect(chat('plain')?.artifacts).toHaveLength(3);
        expect(chat('afterTools')?.lastReplyPreview).toBe('All set 😀');
        expect(chat('farBack')?.lastReplyPreview).toBe('The answer');
        expect(chat('unanswered')?.lastReplyPreview).toBeUndefined();
        expect(chat('empty-running')?.lastReplyPreview).toBe('Working on empty');
        // A chat that runs again shows its new answer.
        await store.updateProcess('full-plain', { endTime: at(80), lastEventAt: at(80) });
        await same('getSandbox', { id: 'full' });

        // Hosting is off: only this server's own sandboxes are shown.
        const read = async (id: string) => (await same('getSandbox', { id })).code;
        expect([await read('remote'), await read('local'), await read('removed'), await read('none')])
            .toEqual(['permission_denied', undefined, 'permission_denied', 'permission_denied']);
        expect((await same('listSandboxes', { origin: 'srv-a' })).code).toBe('permission_denied');
        await host(true);
        for (const id of [...Object.keys(RECORDS), 'none', 'random1', 'random2', 'random3']) {await same('getSandbox', { id });}
        expect(await read('removed')).toBe('not_found');
        for (const origin of ['srv-a', 'srv-a:p1', 'srv-a:', 'p1', 'srv-b', 'me', `me:${project}`, 'no']) {await same('listSandboxes', { origin });}
        expect((await same('listSandboxes', { origin: 'srv-a:p1' })).sandboxes).not.toHaveLength(0);
    }, 60_000);

    // With everything on, coc-server has the sandboxes too.
    it.skipIf(process.env.COC_CONFORMANCE_OWNERS === 'all')('leaves the reads it does not build to Node', async () => {
        // Node has the sandboxes here, and only their owner can look into a checkout or tell the room left.
        await same('getSandbox', { id: 'local', closeCheck: true }, false);
        await same('getSandboxCapacity', {}, false, ['freeBytes', 'hostLoad']);
        await same('listSandboxThreads', { projectId: project }, false);
    });

    it('fails on a damaged record as Node does, and names what failed', async () => {
        records.put('_server', 'zz', { id: 'zz' });
        const db = store.getDatabase();
        db.prepare("UPDATE documents SET json = '{' WHERE collection = 'sandboxes' AND id = 'zz'").run();
        const [ours, node] = await Promise.all([post(front.url, 'listSandboxes', {}), post(front.url, 'listSandboxes', {}, { node: true })]);
        expect([ours.status, node.status]).toEqual([500, 500]);
        expect(JSON.parse(ours.body.toString()).code).toBe(JSON.parse(node.body.toString()).code);
        expect(JSON.parse(ours.body.toString()).message).toMatch(/^reading the sandboxes failed: the record of zz is not JSON/);
    });
});
