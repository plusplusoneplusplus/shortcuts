/**
 * The usage aggregates of `ServerService` (`ListTokenUsage`,
 * `ListTurnPerformance`) must be the same whoever reads them: coc-server
 * answers them from the chat database it owns, and the same request with
 * `?node` is left to Node. Both answers must match byte for byte, in both
 * encodings, but for `generated_at`, the time of the call. Maps must keep
 * Node's order. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as http from 'http';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fromJsonString, toBinary } from '@bufbuild/protobuf';
import { ServerService } from '@plusplusoneplusplus/coc-api';
import { TurnPerformanceStore, type TurnPerformanceEvent } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore, type AIProcess } from '@plusplusoneplusplus/forge';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

type Method = 'listTokenUsage' | 'listTurnPerformance';
/** `generated_at`'s field number. */
const GENERATED_AT: Record<Method, number> = { listTokenUsage: 3, listTurnPerformance: 8 };
interface Answer { status: number; type?: string; body: Buffer; byFront: boolean }

function post(baseUrl: string, method: Method, request: object, { proto = false, node = false } = {}): Promise<Answer> {
    const { input, name } = ServerService.method[method];
    const text = JSON.stringify(request);
    const body = proto ? Buffer.from(toBinary(input, fromJsonString(input, text))) : Buffer.from(text);
    const url = new URL(`/rpc/${ServerService.typeName}/${name}${node ? '?node' : ''}`, baseUrl);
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

function varint(bytes: Buffer, at: number): [number, number] {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
        const byte = bytes[at++];
        value += (byte & 0x7f) * 2 ** shift;
        if (byte < 0x80) {return [value, at];}
    }
}

/** The message without one top-level field. */
function withoutField(bytes: Buffer, field: number): Buffer {
    const kept: Buffer[] = [];
    let at = 0;
    while (at < bytes.length) {
        const start = at;
        const [tag, next] = varint(bytes, at);
        at = next;
        switch (tag & 7) {
            case 0: at = varint(bytes, at)[1]; break;
            case 1: at += 8; break;
            case 2: { const [length, from] = varint(bytes, at); at = from + length; break; }
            case 5: at += 4; break;
            default: throw new Error(`wire type ${tag & 7}`);
        }
        if (Math.floor(tag / 8) !== field) {kept.push(bytes.subarray(start, at));}
    }
    return Buffer.concat(kept);
}

const T0 = Date.UTC(2026, 0, 2, 23, 30, 0, 0);
const at = (hours: number) => new Date(T0 + hours * 3600_000);
type Loose = Record<string, unknown>;

const usage = (input: number, over: Loose = {}) => ({
    inputTokens: input, outputTokens: 33.5, cacheReadTokens: 900, cacheWriteTokens: 2, totalTokens: input + 33.5, turnCount: 2, ...over,
});
/** Chats: models in an order a JavaScript object reorders, priced and unpriced, days in several zones. */
const CHATS: Array<{ id: string; startTime: Date; metadata: Loose; usage?: unknown }> = [
    { id: 'zeta', startTime: at(0), metadata: { model: 'zeta-model' }, usage: usage(100.4, { duration: 1500.5, cost: 0.25 }) },
    { id: 'ten', startTime: at(0.5), metadata: { model: '10' }, usage: usage(1) },
    { id: 'two', startTime: at(1), metadata: { model: '2' }, usage: usage(2.5, { actualUsdCost: 0.5, displayedUsdCostSource: 'native' }) },
    { id: 'sonnet', startTime: at(2), metadata: { model: 'claude-sonnet-4.6', provider: 'claude' }, usage: usage(12000, { estimatedUsdCost: 0.01, costBreakdown: { inputUsd: 0.01, cachedInputUsd: 0, cacheWriteUsd: 0, outputUsd: 0.002 }, pricingSource: 'x', pricingUnavailable: true }) },
    { id: 'gpt', startTime: at(-30), metadata: { model: 'gpt-5' }, usage: usage(5000) },
    { id: 'provider', startTime: at(-30), metadata: { provider: 'codex' }, usage: usage(7) },
    { id: 'unknown', startTime: at(-60), metadata: {}, usage: usage(9) },
    { id: 'none', startTime: at(0), metadata: { model: 'none' } },
    { id: 'recent', startTime: new Date(Date.now() - 3600_000), metadata: { model: 'zeta-model' }, usage: usage(11) },
    { id: 'week', startTime: new Date(Date.now() - 5 * 86400_000), metadata: { model: 'gpt-5' }, usage: usage(13, { turnCount: 1 }) },
];

const event = (id: string, over: Partial<TurnPerformanceEvent> = {}): TurnPerformanceEvent => ({
    id, processId: 'zeta', turnIndex: 0, workspaceId: 'ws', provider: 'claude', model: 'm', effortTier: null, mode: 'ask', kind: 'chat',
    enqueuedAt: null, startedAt: at(0).toISOString(), firstOutputAt: at(0.01).toISOString(), endedAt: at(0.02).toISOString(),
    ttftMs: 120, queueWaitMs: null, generationMs: 1000, wallMs: 4000, inputTokens: 10, outputTokens: 40, totalTokens: 50,
    tpsGeneration: 12.5, tpsWall: 10, status: 'completed', ...over,
});
const EVENTS: TurnPerformanceEvent[] = [
    event('e1'),
    event('e2', { turnIndex: 1, ttftMs: null, firstOutputAt: null, outputTokens: null, tpsGeneration: null, tpsWall: null }),
    event('e3', { processId: 'ten', provider: null, status: 'errored' }),
    event('e4', { processId: 'ten', provider: 'codex', model: '10', outputTokens: 2.5, ttftMs: 333.3, kind: null, workspaceId: null }),
    event('e5', { processId: 'ten', turnIndex: 2, model: '2', ttftMs: 1, tpsGeneration: 99.125, startedAt: new Date(Date.now() - 3600_000).toISOString() }),
    event('e6', { processId: 'two', status: 'cancelled' }),
    event('e7', { processId: 'two', turnIndex: 10, model: 'é 😀', ttftMs: 77.7777, startedAt: at(30).toISOString() }),
];

describe.skipIf(why !== undefined)(`Rust front server usage${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let store: SqliteProcessStore;

    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server', COC_SERVICE_OWNER_SERVER_SERVICE: 'server' });
        store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        for (const chat of CHATS) {
            await store.addProcess({
                id: chat.id, type: 'chat', promptPreview: chat.id, fullPrompt: chat.id, status: 'completed', startTime: chat.startTime,
                metadata: { type: 'chat', workspaceId: 'ws', ...chat.metadata }, ...(chat.usage ? { cumulativeTokenUsage: chat.usage } : {}),
            } as unknown as AIProcess);
        }
        const turns = new TurnPerformanceStore(store.getDatabase());
        for (const e of EVENTS) {expect(turns.record(e)).toBe(true);}
    }, 180_000);
    afterAll(async () => {
        store?.close();
        await front?.close();
    });

    /** Both answers, but for the time of the call; `byFront`: coc-server answers it itself. */
    async function same(method: Method, request: object, byFront = true): Promise<Answer> {
        let json: Answer | undefined;
        for (const proto of [true, false]) {
            const [ours, node] = await Promise.all([post(front.url, method, request, { proto }), post(front.url, method, request, { proto, node: true })]);
            const name = `${method} ${JSON.stringify(request)}${proto ? ' (proto)' : ''}`;
            const shown = ({ status, type, body }: Answer) => ({
                status, type,
                body: status !== 200 ? body.toString() : proto ? withoutField(body, GENERATED_AT[method]).toString('hex') : body.toString().replace(/"generatedAt":"[^"]*"/, ''),
            });
            expect(shown(ours), name).toEqual(shown(node));
            expect([ours.byFront, node.byFront], `answered by coc-server: ${name}`).toEqual([byFront, false]);
            if (!proto) {json = ours;}
        }
        return json!;
    }

    it('adds up the same token usage', async () => {
        for (const request of [
            {}, { days: 1 }, { days: 7 }, { days: 30 }, { days: -1 }, { days: 2147483647 },
            { timeZone: 'America/Los_Angeles' }, { timeZone: 'Asia/Kolkata', days: 7 }, { timeZone: 'Pacific/Chatham' },
            { timeZone: 'Nope/Zone' }, { timeZone: 'utc' }, { timeZone: 'A'.repeat(64) }, { timeZone: 'A'.repeat(65) },
        ]) {await same('listTokenUsage', request);}
        const answer = JSON.parse((await same('listTokenUsage', {})).body.toString()) as { days: Array<{ byModel: Loose }> };
        // Node's object order: integer-like keys first.
        expect(Object.keys(answer.days.find(day => '10' in day.byModel)!.byModel).slice(0, 2)).toEqual(['2', '10']);
    }, 60_000);

    it('groups the same turn performance', async () => {
        for (const request of [
            {}, { groupBy: ['model'] }, { groupBy: ['workspace'] }, { groupBy: ['kind'] }, { groupBy: ['turnIndex'] }, { groupBy: ['day'] },
            { groupBy: ['turnIndex,model', 'model'] }, { groupBy: [' provider , day ', ''] }, { groupBy: ['day', 'kind', 'workspace', 'provider', 'model', 'turnIndex'] },
            { firstTurnOnly: true }, { chatId: 'ten' }, { chatId: 'ten', firstTurnOnly: true, groupBy: ['model'] }, { chatId: 'nobody' },
            { days: 1 }, { days: 1, groupBy: ['model'] }, { days: -2 },
        ]) {await same('listTurnPerformance', request);}
        // Checked before any read, with Node's words.
        for (const groupBy of [['colour'], ['model, nope'], [',', 'Model']]) {
            const answer = await same('listTurnPerformance', { groupBy });
            expect(answer.status).toBe(400);
        }
    }, 60_000);

    it('fails the same way on a damaged chat, naming what failed', async () => {
        store.getDatabase().exec("UPDATE processes SET start_time = 'not a time' WHERE id = 'gpt'");
        for (const proto of [true, false]) {
            const [ours, node] = await Promise.all([post(front.url, 'listTokenUsage', {}, { proto }), post(front.url, 'listTokenUsage', {}, { proto, node: true })]);
            const code = (a: Answer) => (JSON.parse(a.body.toString()) as { code?: string }).code;
            expect([ours.status, ours.type, code(ours)]).toEqual([node.status, node.type, code(node)]);
            expect(ours.status).toBe(500);
            expect(ours.byFront).toBe(true);
            expect((JSON.parse(ours.body.toString()) as { message: string }).message).toMatch(/^reading the token usage failed: /);
        }
    });
});
