import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    EventService, ProjectService, createCocClient, createCocTransport, moveProjectToFront, moveProjectToPlace,
    sortProjectsByOrder, startMockCocServer, type MockCocServer, type Project,
} from '../src';

const p = (id: string, name = id, pinned = false) => ({ id, name, pinned });

describe('sortProjectsByOrder', () => {
    it('sorts by name when nothing is saved', () => {
        expect(sortProjectsByOrder([p('b', 'Beta'), p('a', 'alpha')], []).map(x => x.id)).toEqual(['a', 'b']);
    });
    it('puts pinned first, unsaved before saved, then the saved order', () => {
        const all = [p('a'), p('b'), p('c'), p('new'), p('pin', 'pin', true)];
        expect(sortProjectsByOrder(all, ['c', 'a', 'b']).map(x => x.id)).toEqual(['pin', 'new', 'c', 'a', 'b']);
    });
});

describe('moveProjectToPlace', () => {
    it('moves one id to a place, shifting the ids between', () => {
        expect(moveProjectToPlace(['a', 'b', 'c', 'd'], 'd', 1)).toEqual(['a', 'd', 'b', 'c']);
        expect(moveProjectToPlace(['a', 'b', 'c', 'd'], 'a', 2)).toEqual(['b', 'c', 'a', 'd']);
    });
    it('clamps past the end and leaves unknown ids alone', () => {
        expect(moveProjectToPlace(['a', 'b'], 'a', 9)).toEqual(['b', 'a']);
        expect(moveProjectToPlace(['a', 'b'], 'gone', 0)).toEqual(['a', 'b']);
    });
    it('moveProjectToFront', () => {
        expect(moveProjectToFront(['a', 'b', 'c'], 'c')).toEqual(['c', 'a', 'b']);
    });
});

describe('mock UpdateProject sort_order', () => {
    let server: MockCocServer;
    const projects = () => createCocClient(ProjectService, createCocTransport({ baseUrl: server.url }));
    /** The projects watch's first snapshot, in the order it lists them. */
    const listed = async (): Promise<Project[]> => {
        const events = createCocClient(EventService, createCocTransport({ baseUrl: server.url }));
        const controller = new AbortController();
        const out: Project[] = [];
        try {
            for await (const res of events.watch({ subscriptions: [{ id: 's', target: { case: 'projects', value: {} } }] }, { signal: controller.signal })) {
                if (res.event.case === 'project') {out.push(res.event.value);}
                if (res.event.case === 'synced') {break;}
            }
        } finally {
            controller.abort();
        }
        return out;
    };

    beforeAll(async () => { server = await startMockCocServer({ port: 0, replyDelayMs: 0 }); });
    afterAll(async () => { await server.close(); });

    it('saves the order and lists by sort_order', async () => {
        const client = projects();
        await client.createProject({ name: 'Zed' });
        await client.createProject({ name: 'Ann' });
        const before = await listed();
        expect(before.map(x => x.sortOrder)).toEqual([...before.map(x => x.sortOrder)].sort((a, b) => a - b));
        const unpinned = before.filter(x => !x.pinned);
        const last = unpinned[unpinned.length - 1];
        await client.updateProject({ project: { id: last.id, sortOrder: unpinned[0].sortOrder }, updateMask: { paths: ['sort_order'] } });
        const after = (await listed()).filter(x => !x.pinned).map(x => x.id);
        expect(after).toEqual([last.id, ...unpinned.slice(0, -1).map(x => x.id)]);
    });

    it('refuses a negative place', async () => {
        const [first] = await listed();
        const err = await projects().updateProject({ project: { id: first.id, sortOrder: -1 }, updateMask: { paths: ['sort_order'] } }).catch(e => e);
        expect(ConnectError.from(err).code).toBe(Code.InvalidArgument);
    });
});
