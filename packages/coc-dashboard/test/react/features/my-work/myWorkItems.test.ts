import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('../../../../src/react/features/my-work/myWorkItems');

import {
    addedDay, archiveDoneMyWorkItems, createMyWorkItem, isDone, listMyWorkItems, readMyWorkTimeline, updateMyWorkItem,
} from '../../../../src/react/features/my-work/myWorkItems';
import { resetSpaCocClientForTests } from '../../../../src/react/api/cocClient';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
let calls: { method: string; body: any }[];
let answers: Record<string, unknown | ((body: any) => Response)>;

beforeEach(() => {
    resetSpaCocClientForTests();
    calls = [];
    answers = {};
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        const method = String(url).split('/').pop()!;
        const raw = init?.body;
        const body = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array));
        calls.push({ method, body });
        const answer = answers[method];
        return typeof answer === 'function' ? (answer as (b: any) => Response)(body) : json(answer ?? {});
    }));
});
afterEach(() => vi.unstubAllGlobals());

describe('myWorkItems', () => {
    it('pages through the work items and splits follow-ups by person', async () => {
        answers.ListWorkItems = (body: any) => json(body.pageToken
            ? { workItems: [{ id: 'f', title: 'Ask', person: 'Sam' }] }
            : { workItems: [{ id: 'a', title: 'Do', status: 'WORK_ITEM_STATUS_DONE', createdAt: '2026-08-09T10:00:00Z' }], nextPageToken: 'p2' });
        const { actionItems, followUps } = await listMyWorkItems();
        expect(calls.map(c => [c.method, c.body.repoId, c.body.pageToken ?? ''])).toEqual([['ListWorkItems', 'my_work', ''], ['ListWorkItems', 'my_work', 'p2']]);
        expect(actionItems.map(w => [w.id, isDone(w), addedDay(w)])).toEqual([['a', true, '2026-08-09']]);
        expect(followUps.map(w => [w.id, w.person])).toEqual([['f', 'Sam']]);
    });

    it('writes done, title and due with a field mask, adds and archives', async () => {
        answers.UpdateWorkItem = { archivedCount: 2 };
        await updateMyWorkItem('a', { done: true, title: 'New', due: null });
        await createMyWorkItem('Ship');
        expect(await archiveDoneMyWorkItems()).toBe(2);
        expect(calls.map(c => [c.method, c.body])).toEqual([
            ['UpdateWorkItem', { repoId: 'my_work', workItem: { id: 'a', status: 'WORK_ITEM_STATUS_DONE', title: 'New' }, updateMask: 'status,title,due' }],
            ['CreateWorkItem', { repoId: 'my_work', title: 'Ship' }],
            ['UpdateWorkItem', { repoId: 'my_work', workItem: { archived: true }, updateMask: 'archived' }],
        ]);
    });

    it('reads the timeline note, and a missing note is empty', async () => {
        answers.GetFile = { content: '## 2026-08-09\n- 06:00 cutover slipped\n' };
        expect((await readMyWorkTimeline()).entries.map(e => e.text)).toEqual(['cutover slipped']);
        answers.GetFile = () => json({ code: 'not_found', message: 'gone' }, 404);
        expect(await readMyWorkTimeline()).toEqual({ entries: [], total: 0, notePath: 'Work/timeline.md' });
    });

    describe('addedDay time zones', () => {
        const originalTz = process.env.TZ;
        afterEach(() => {
            if (originalTz === undefined) delete process.env.TZ; else process.env.TZ = originalTz;
        });

        it.each([
            ['America/Los_Angeles', '2026-12-24T07:30:00Z'],
            ['Asia/Shanghai', '2026-12-23T15:30:00Z'],
        ])('names the local day an item created at 23:30 Dec 23 in %s', (tz, createdAt) => {
            process.env.TZ = tz;
            expect(addedDay({ createdAt: timestampFromDate(new Date(createdAt)) } as any)).toBe('2026-12-23');
        });
    });
});
