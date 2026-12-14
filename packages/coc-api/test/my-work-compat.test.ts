import { describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import { WorkItemSchema, WorkItemStatus } from '../src/gen/coc/v1/work_item_pb';
import { RootKind } from '../src/gen/coc/v1/file_pb';
import { createMyWorkFacade, myWorkTaskOf } from '../src/my-work-compat';

function fakes(opts: { items?: ReturnType<typeof create<typeof WorkItemSchema>>[]; timeline?: string | Error } = {}) {
    const calls: { method: string; req: any }[] = [];
    const workItems = {
        listWorkItems: async (req: any) => { calls.push({ method: 'list', req }); return { workItems: opts.items ?? [], nextPageToken: '', total: 0 }; },
        createWorkItem: async (req: any) => { calls.push({ method: 'create', req }); return { workItem: create(WorkItemSchema, { id: 'new1', title: req.title }) }; },
        updateWorkItem: async (req: any) => { calls.push({ method: 'update', req }); return { archivedCount: 3 }; },
    };
    const files = {
        getFile: async (req: any) => {
            calls.push({ method: 'getFile', req });
            if (opts.timeline instanceof Error) {throw opts.timeline;}
            return { content: opts.timeline ?? '' };
        },
    };
    return { calls, facade: createMyWorkFacade(workItems as never, files as never) };
}

describe('createMyWorkFacade', () => {
    it('splits work items into action items and follow-ups in the REST shape', async () => {
        const { calls, facade } = fakes({ items: [
            create(WorkItemSchema, { id: 'a', title: 'Ship', status: WorkItemStatus.DONE, due: '2026-08-19', tags: ['x'], externalUrl: 'https://x.test',
                createdAt: timestampFromDate(new Date('2026-01-05T00:00:00Z')) }),
            create(WorkItemSchema, { id: 'b', title: 'Ping', status: WorkItemStatus.CREATED, person: 'Sarah' }),
        ] });
        expect(await facade.getTasks()).toEqual({
            actionItems: [{ id: 'a', text: 'Ship', checked: true, due: '2026-08-19', tags: ['x'], sourceUrl: 'https://x.test', addedAt: '2026-01-05' }],
            followUps: [{ id: 'b', text: 'Ping', checked: false, person: 'Sarah' }],
        });
        expect(calls[0]?.req).toMatchObject({ repoId: 'my_work' });
    });

    it('maps a patch onto the masked fields', async () => {
        const { calls, facade } = fakes();
        await facade.patchTask('a', { checked: true, text: 'New', due: null });
        expect(calls[0]?.req.workItem).toMatchObject({ id: 'a', status: WorkItemStatus.DONE, title: 'New', due: '' });
        expect(calls[0]?.req.updateMask.paths).toEqual(['status', 'title', 'due']);
        await facade.patchTask('a', { checked: false });
        expect(calls[1]?.req.workItem.status).toBe(WorkItemStatus.CREATED);
    });

    it('adds to the right list and archives with an empty id', async () => {
        const { calls, facade } = fakes();
        expect(await facade.addTask({ list: 'action', text: 'T', person: 'ignored' })).toEqual({ id: 'new1' });
        await facade.addTask({ list: 'followup', text: 'F', person: 'Bob' });
        expect(calls.map(c => c.req.person)).toEqual(['', 'Bob']);
        await expect(facade.addTask({ list: 'followup', text: 'F' })).rejects.toMatchObject({ code: Code.InvalidArgument });
        expect(await facade.archiveTasks()).toEqual({ archived: 3 });
        expect(calls.at(-1)?.req).toMatchObject({ workItem: { id: '', archived: true }, updateMask: { paths: ['archived'] } });
    });

    it('reads and parses the timeline note; a missing note is empty', async () => {
        const note = '## 2026-08-09\n- 06:00 **[contoso]** cutover slipped → [thread](threads/contoso.md)\n';
        const { calls, facade } = fakes({ timeline: note });
        const res = await facade.getTimeline();
        expect(res).toMatchObject({ total: 1, notePath: 'Work/timeline.md' });
        expect(res.entries[0]).toMatchObject({ date: '2026-08-09', time: '06:00', thread: 'contoso', link: { kind: 'note', path: 'Work/threads/contoso.md' } });
        expect(calls[0]?.req).toEqual({ root: { kind: RootKind.NOTES, id: 'my_work', name: '' }, path: 'Work/timeline.md' });
        expect(await fakes({ timeline: new ConnectError('gone', Code.NotFound) }).facade.getTimeline()).toEqual({ entries: [], total: 0, notePath: 'Work/timeline.md' });
        await expect(fakes({ timeline: new ConnectError('boom', Code.Internal) }).facade.getTimeline()).rejects.toThrow('boom');
    });

    it('drops empty optional fields', () => {
        expect(myWorkTaskOf(create(WorkItemSchema, { id: 'x', title: 'T' }))).toEqual({ id: 'x', text: 'T', checked: false });
    });
});
