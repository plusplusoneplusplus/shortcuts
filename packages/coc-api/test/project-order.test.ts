import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import {
    EventService, ProjectReorderError, ProjectService, applyProjectReorder, createCocClient, createCocTransport, moveProjectToFront,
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

describe('applyProjectReorder', () => {
    it('moves the given ids within the places they hold', () => {
        expect(applyProjectReorder(['p1', 'p2', 'a', 'b', 'c'], ['c', 'a', 'b'])).toEqual(['p1', 'p2', 'c', 'a', 'b']);
        expect(applyProjectReorder(['a', 'b', 'c', 'd'], ['d', 'b'])).toEqual(['a', 'd', 'c', 'b']);
    });
    it('skips unknown ids and refuses repeats', () => {
        expect(applyProjectReorder(['a', 'b'], ['gone', 'b', 'a'])).toEqual(['b', 'a']);
        expect(() => applyProjectReorder(['a', 'b'], ['a', 'a'])).toThrow(ProjectReorderError);
    });
    it('moveProjectToFront', () => {
        expect(moveProjectToFront(['a', 'b', 'c'], 'c')).toEqual(['c', 'a', 'b']);
    });
});

describe('mock ReorderProjects', () => {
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
        const unpinned = before.filter(x => !x.pinned).map(x => x.id);
        const reversed = [...unpinned].reverse();
        const res = await client.reorderProjects({ projectIds: reversed });
        expect(res.projects.filter(x => !x.pinned).map(x => x.id)).toEqual(reversed);
        expect((await listed()).filter(x => !x.pinned).map(x => x.id)).toEqual(reversed);
    });

    it('refuses a repeated id', async () => {
        const [first] = await listed();
        const err = await projects().reorderProjects({ projectIds: [first.id, first.id] }).catch(e => e);
        expect(ConnectError.from(err).code).toBe(Code.InvalidArgument);
    });
});
