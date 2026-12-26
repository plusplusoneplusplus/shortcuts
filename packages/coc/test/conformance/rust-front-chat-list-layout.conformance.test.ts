/**
 * Chat folders, pinned and filed chat groups, the pin order and what was read
 * must be the same asked directly and through the Node server, which passes
 * the calls on, and as in the snapshots. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { addChat, ended, iso } from './front-chats';
import { expectLogged } from './answer-log';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

type Body = Record<string, unknown>;
/** `ids`: the folders this server made, in order, which are random. */
interface Side { front: RustFront; store: SqliteProcessStore; ids: string[] }

describe.skipIf(why !== undefined)(`Rust front chat list layout${why ? ` [skipped: ${why}]` : ''}`, () => {
    /** Asked through its Node server, and directly. */
    let node: Side;
    let rust: Side;
    let log: unknown[];
    let scopes = 0;
    let scopeId: string;

    const start = async (): Promise<Side> => {
        const front = await startRustFront('127.0.0.1', { COC_STORE_OWNER_SQLITE: 'server' });
        return { front, store: new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') }), ids: [] };
    };
    /** One request; `<1>` in it is the first folder made, and in the answer too. Times of the change itself read `<now>`. */
    const call = async (side: Side, method: string, body: Body) => {
        const { front, ids } = side;
        const res = await fetch(`${front.url}/rpc/coc.v1.ProjectService/${method}${side === node ? '?node' : ''}`, {
            method: 'POST', headers: { 'content-type': 'application/json', 'accept-encoding': 'identity' },
            body: JSON.stringify(body).replace(/<(\d+)>/g, (_, n: string) => ids[Number(n) - 1]),
        });
        const text = (await res.text()).replace(/folder-[0-9a-f]{8}-[0-9a-f-]{27}/g, id => {
            if (!ids.includes(id)) {ids.push(id);}
            return `<${ids.indexOf(id) + 1}>`;
        }).replace(/"20(?!30|26-01-02)\d\d-[^"]*Z"/g, '"<now>"');
        return { status: res.status, type: res.headers.get('content-type'), json: JSON.parse(text) as Body };
    };
    const same = async (method: string, body: Body, status = 200) => {
        const [fromNode, fromRust] = [await call(node, method, body), await call(rust, method, body)];
        const asked = `${method} ${JSON.stringify(body)}`;
        expect(fromRust, asked).toEqual(fromNode);
        expect(fromNode.status, asked).toBe(status);
        log.push([asked.slice(0, 200), fromRust]);
        return fromNode.json;
    };
    /** A change, after which both lists must be the same too. */
    const change = async (method: string, body: Body, status = 200) => {
        const answer = await same(method, { scopeId, ...body }, status);
        await same('GetChatList', { scopeId });
        return answer;
    };

    beforeAll(async () => { [node, rust] = await Promise.all([start(), start()]); }, 180_000);
    afterAll(async () => { await Promise.all([node, rust].map(async side => { side?.store.close(); await side?.front.close(); })); });
    beforeEach(async () => {
        log = [];
        scopeId = `ws-${++scopes}`;
        for (const side of [node, rust]) {
            side.ids.length = 0;
            await side.store.registerWorkspace({ id: scopeId, name: scopeId, rootPath: `/none/${scopeId}` });
            for (const [n, chat] of [{ ...ended, pinnedAt: iso(1) }, { ...ended, pinnedAt: iso(2) }, ended, { status: 'running' }].entries()) {
                await addChat(side.store, `${scopeId}-c${n}`, scopeId, chat);
            }
        }
    });

    afterEach(() => expectLogged(log));

    it('makes, changes and deletes folders', async () => {
        await change('CreateChatFolder', { folder: { name: ' Work ' } });
        await change('CreateChatFolder', { folder: { name: 'Work', color: 'red' } });
        await change('CreateChatFolder', { folder: { name: 'Third é', color: 'pink' } });
        await change('UpdateChatFolder', { folder: { id: '<1>', name: 'Renamed', color: 'green', sortIndex: -2.5 }, updateMask: 'name,color,sortIndex' });
        await change('UpdateChatFolder', { folder: { id: '<2>', name: 'Not saved', sortIndex: 7 }, updateMask: 'sortIndex' });
        for (const folder of [{}, { name: ' ' }, { name: 'x', color: 'mauve' }, { name: 'n'.repeat(500) }]) {await change('CreateChatFolder', { folder }, 400);}
        await change('CreateChatFolder', {}, 400);
        for (const [folder, updateMask] of [[{ id: '<1>', name: '' }, 'name'], [{ id: '<1>', color: '' }, 'color'], [{ id: '<1>' }, ''], [{ id: '<1>' }, 'id,name'], [{ name: 'x' }, 'name']] as const) {
            await change('UpdateChatFolder', { folder, updateMask }, 400);
        }
        await change('UpdateChatFolder', { folder: { id: 'none', name: 'x' }, updateMask: 'name' }, 404);
        await change('UpdateChatGroupPlacement', { group: { type: 'ralph-session', id: 'r-1', folderId: '<1>' }, updateMask: 'folderId' });
        for (const { ids } of [node, rust]) {expect(ids).toHaveLength(3);}
        expect((await change('DeleteChatFolder', { id: '<1>' })).unfiledGroups).toEqual([{ type: 'ralph-session', id: 'r-1' }]);
        for (const id of ['<1>', '', 'none']) {await change('DeleteChatFolder', { id }, 404);}
    });

    it('pins and files chat groups', async () => {
        await change('CreateChatFolder', { folder: { name: 'F' } });
        const place = (group: Body, updateMask: string, status = 200) => change('UpdateChatGroupPlacement', { group, updateMask }, status);
        await place({ type: 'ralph-session', id: 'r-1', pinnedAt: iso(1) }, 'pinned');
        await place({ type: 'spawned-tree', id: `${scopeId}-c0`, pinnedAt: iso(1), folderId: '<1>' }, 'pinned,folderId');
        await place({ type: 'ralph-session', id: 'r-1' }, 'pinned');
        await place({ type: 'spawned-tree', id: `${scopeId}-c0` }, 'folderId');
        await place({ type: 'ralph-session', id: 'r-1', folderId: 'none' }, 'folderId', 404);
        await place({ type: 'other', id: 'x', pinnedAt: iso(1) }, 'pinned');
        await place({ type: 'other', id: 'x', folderId: '<1>' }, 'folderId', 400);
        for (const group of [{}, { type: 'ralph-session' }, { id: 'x' }]) {await place(group, 'pinned', 400);}
        await place({ type: 'ralph-session', id: 'r-1' }, 'type', 400);
        await place({ type: 'ralph-session', id: 'r-1' }, '', 400);
    });

    it('orders the pins', async () => {
        await change('UpdateChatGroupPlacement', { group: { type: 'ralph-session', id: 'r-1', pinnedAt: iso(1) }, updateMask: 'pinned' });
        const order = (pinOrder: Body[], status = 200) => change('UpdateChatList', { pinOrder, updateMask: 'pinOrder' }, status);
        const { pinned } = await order([{ chatId: `${scopeId}-c0` }, { group: { type: 'ralph-session', id: 'r-1' } }, { chatId: `${scopeId}-c1` }, { chatId: `${scopeId}-c2` }, { chatId: 'none' }]);
        expect(pinned).toHaveLength(3);
        for (const { store } of [node, rust]) {
            const pins = await Promise.all([0, 1, 2].map(async n => String((await store.getProcess(`${scopeId}-c${n}`))?.pinnedAt ?? '')));
            expect(pins[0] > pins[1] && !pins[2], pins.join()).toBe(true);
        }
        await order([], 400);
        await order([{}], 400);
        await order(Array.from({ length: 501 }, (_, n) => ({ chatId: `x-${n}` })), 400);
    });

    it('keeps what was read', async () => {
        const read = (readAt: Body, status = 200) => change('UpdateChatList', { readAt, updateMask: 'readAt' }, status);
        await read({ [`${scopeId}-c0`]: iso(50), [`${scopeId}-c1`]: '2030-01-02T03:04:05.678901Z', none: iso(1) });
        await read({});
        await change('UpdateChatList', { readAt: { [`${scopeId}-c2`]: iso(50) }, pinOrder: [{ chatId: `${scopeId}-c1` }], updateMask: 'readAt,pinOrder' });
        await change('UpdateChatList', { updateMask: 'scopeId' }, 400);
        await change('UpdateChatList', {}, 400);
    });

    it('refuses unknown repos', async () => {
        const group = { type: 'ralph-session', id: 'r-1' };
        for (const [scope, status] of [['none', 404], ['', 400]] as const) {
            await same('GetChatList', { scopeId: scope }, status);
            await same('CreateChatFolder', { scopeId: scope, folder: { name: 'x' } }, status);
            await same('UpdateChatFolder', { scopeId: scope, folder: { id: 'x' }, updateMask: 'name' }, status);
            await same('DeleteChatFolder', { scopeId: scope, id: 'x' }, status);
            await same('UpdateChatGroupPlacement', { scopeId: scope, group, updateMask: 'pinned' }, status);
            await same('UpdateChatList', { scopeId: scope, pinOrder: [{ chatId: 'x' }], updateMask: 'pinOrder' }, status);
        }
        await same('UpdateChatList', { scopeId: 'none', updateMask: 'readAt' });
    });
});
