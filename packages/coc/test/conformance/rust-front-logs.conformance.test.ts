/**
 * The live server log kept by the Rust front (COC_STORE_OWNER_LOGS=server,
 * COC_SERVICE_OWNER_SERVER_SERVICE=server). Node still answers some callers,
 * from the lines coc-server keeps, so both must show the same ones. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import type { JsonValue } from '@bufbuild/protobuf';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ServerService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { overHttp, overSocket, until, type Stream } from './front-streams';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

describe.skipIf(why)('the server log in the Rust front', () => {
    let front: RustFront;
    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_LOGS: 'server', COC_SERVICE_OWNER_SERVER_SERVICE: 'server' });
    }, 90_000);
    afterAll(() => front?.close());

    const WATCH = 'coc.v1.ServerService/WatchLogs';
    /** Over the dashboard's WebSocket, and over HTTP through Node. */
    const open = (request: object) => Promise.all([
        overSocket(front.url, JSON.stringify({ method: WATCH, request })),
        overHttp(front.url, 'json', request as JsonValue, true, WATCH),
    ]);
    const entries = (stream: Stream): object[] => stream.sent.flatMap(message => {
        const body = /^(?:m|0 )(.*)$/s.exec(message)?.[1];
        expect(body, message).toBeDefined();
        return (JSON.parse(body!) as { entries?: object[] }).entries ?? [];
    });

    it('shows the lines so far, then new ones, from either server', async () => {
        const streams = await open({});
        await until('the first lines', () => streams.every(s => s.sent.length > 0 && entries(s).length > 0));
        const before = entries(streams[0]).length;
        await createCocClient(ServerService, createCocTransport({ baseUrl: front.url })).getServer({});
        await fetch(`${front.url}/no-such-page`);
        // Logged by Node, whatever else coc-server answers itself.
        await fetch(`${front.url}/rpc/coc.v1.ChatService/CreateChat?node`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'hello' }),
        });
        await until('a new line', () => streams.every(s => entries(s).length > before));
        // What is logged by the end of the last round reaches both within one.
        await new Promise(resolve => setTimeout(resolve, 1_000));
        // The first answer is sorted; a line that arrives later comes in after it.
        const byTime = (lines: object[]) => (lines as { time: string }[]).sort((x, y) => Date.parse(x.time) - Date.parse(y.time));
        const [ours, node] = streams.map(stream => byTime(entries(stream)));
        const shared = Math.min(ours.length, node.length);
        expect(shared).toBeGreaterThan(before);
        // Lines of the same moment can come in another order.
        const sorted = (lines: object[]) => lines.slice(-shared).map(line => JSON.stringify(line)).sort();
        expect(sorted(ours)).toEqual(sorted(node));
        streams.forEach(s => s.close());
    });

    it("shows coc-server's own lines among Node's, oldest first", async () => {
        const streams = await open({});
        await until('the first lines', () => streams.every(s => s.sent.length > 0));
        for (const stream of streams) {
            const lines = entries(stream) as { time: string; component?: string; message: string }[];
            expect(lines).toContainEqual(expect.objectContaining({ component: 'coc-server', message: expect.stringContaining('listening on http://') }));
            expect(lines.some(line => line.component !== 'coc-server')).toBe(true);
            const times = lines.map(line => Date.parse(line.time));
            expect(times).toEqual([...times].sort((x, y) => x - y));
            stream.close();
        }
    });

    it('filters by level and session', async () => {
        const streams = await open({ minLevel: 'LOG_LEVEL_FATAL', sessionId: 'none' });
        await until('the first answers', () => streams.every(s => s.sent.length > 0));
        expect(streams.map(s => s.sent)).toEqual([['m{}'], ['0 {}']]);
        streams.forEach(s => s.close());
    });
});
