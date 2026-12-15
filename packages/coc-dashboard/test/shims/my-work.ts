import { vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { WorkItemSchema, WorkItemStatus } from '@plusplusoneplusplus/coc-api';

// My Work reads and writes WorkItemService work items and a FileService note
// (features/my-work/myWorkItems). Component tests fake it as
// `client.myWork.<op>` (getTasks, patchTask, addTask, archiveTasks,
// getTimeline) on the client `getSpaCocClient` hands out, with tasks in the
// old REST shape ({ id, text, checked, person, addedAt, due, tags,
// sourceUrl }). Route myWorkItems' calls to that fake, turning tasks into
// work items. Tests of myWorkItems itself call `vi.unmock` on it.
type RestTask = { id: string; text: string; checked?: boolean; person?: string; addedAt?: string; due?: string; tags?: string[]; sourceUrl?: string };

const workItemOf = (t: RestTask) => create(WorkItemSchema, {
    id: t.id, title: t.text, status: t.checked ? WorkItemStatus.DONE : WorkItemStatus.CREATED, person: t.person ?? '',
    due: t.due ?? '', tags: t.tags ?? [], externalUrl: t.sourceUrl ?? '',
    ...(t.addedAt && !Number.isNaN(Date.parse(t.addedAt)) ? { createdAt: timestampFromDate(new Date(`${t.addedAt.slice(0, 10)}T12:00:00Z`)) } : {}),
});

vi.mock('../../src/react/features/my-work/myWorkItems', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/features/my-work/myWorkItems')>();
    // Calls reach the fake synchronously, as the old api/myWork did (tests assert right after a click).
    // Imported when this mock is built, so it is the test's own cocClient mock.
    const cocClient = await import('../../src/react/api/cocClient') as { getSpaCocClient?: () => { myWork?: Record<string, unknown> } };
    const fake = (op: string): ((...args: unknown[]) => Promise<any>) => {
        let client: { myWork?: Record<string, unknown> } | undefined;
        try { client = cocClient.getSpaCocClient?.(); } catch { client = undefined; }
        const fn = client?.myWork?.[op];
        if (typeof fn !== 'function') {return () => Promise.reject(new Error(`myWork.${op} is not faked in this test`));}
        return (fn as (...a: unknown[]) => Promise<unknown>).bind(client!.myWork);
    };
    return {
        ...actual,
        listMyWorkItems: async () => {
            const tasks = await (fake('getTasks'))() as { actionItems?: RestTask[]; followUps?: RestTask[] };
            return { actionItems: (tasks?.actionItems ?? []).map(workItemOf), followUps: (tasks?.followUps ?? []).map(workItemOf) };
        },
        updateMyWorkItem: async (id: string, patch: { done?: boolean; title?: string; due?: string | null }) => {
            await (fake('patchTask'))(id, {
                ...(patch.done !== undefined ? { checked: patch.done } : {}),
                ...(patch.title !== undefined ? { text: patch.title } : {}),
                ...(patch.due !== undefined ? { due: patch.due } : {}),
            });
        },
        createMyWorkItem: async (title: string) => { await (fake('addTask'))({ list: 'action', text: title }); },
        archiveDoneMyWorkItems: async () => ((await (fake('archiveTasks'))()) as { archived?: number } | undefined)?.archived ?? 0,
        readMyWorkTimeline: async () => (fake('getTimeline'))(),
    };
});
