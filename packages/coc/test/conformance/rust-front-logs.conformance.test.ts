/**
 * The live server log kept by the Rust front (COC_STORE_OWNER_LOGS=server,
 * COC_SERVICE_OWNER_SERVER_SERVICE=server). Node still answers some callers,
 * from the lines coc-server keeps, so both must show the same ones. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ServerService, createCocClient, createCocTransport } from '@plusplusoneplusplus/coc-api';
import { overSocket, until, type Stream } from './front-streams';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

describe.skipIf(why)('the server log in the Rust front', () => {
    let front: RustFront;
    beforeAll(async () => {
        front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_LOGS: 'server', COC_SERVICE_OWNER_SERVER_SERVICE: 'server' });
    }, 90_000);
    afterAll(() => front?.close());

    /** coc-server's own answer, and Node's. */
    const open = (request: object) => Promise.all([false, true].map(node =>
        overSocket(front.url, JSON.stringify({ method: 'coc.v1.ServerService/WatchLogs', request }), node)));
    const entries = (stream: Stream): object[] => stream.sent.flatMap(message => {
        expect(message[0], message).toBe('m');
        return (JSON.parse(message.slice(1)) as { entries?: object[] }).entries ?? [];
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
        // Each answer starts with the lines so far, oldest first, then adds new
        // ones as they come. Node's lines come in batches, so a batch that
        // lands between the two starts is in time order in one answer and
        // after coc-server's newer lines in the other.
        const byTime = (lines: object[]) => [...lines].sort((a, b) => Date.parse((a as { time: string }).time) - Date.parse((b as { time: string }).time));
        const [ours, node] = streams.map(entries).map(byTime);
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
        expect(streams.map(s => s.sent)).toEqual([['m{}'], ['m{}']]);
        streams.forEach(s => s.close());
    });
});
