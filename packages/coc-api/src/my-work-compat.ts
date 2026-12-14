/**
 * The REST My Work client (`client.myWork.getTasks`, `patchTask`, `addTask`,
 * `archiveTasks`, `getTimeline` in coc-client) over WorkItemService with repo
 * id `my_work` and FileService (the timeline note), keeping the REST answers
 * so the Today tab moves onto the RPC without changing its shapes.
 * Browser-safe.
 */
import { Code, ConnectError, type Client } from '@connectrpc/connect';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { RootKind, type FileService } from './gen/coc/v1/file_pb';
import type { MessageInitShape } from '@bufbuild/protobuf';
import { WorkItemStatus, type WorkItem, type WorkItemSchema, type WorkItemService } from './gen/coc/v1/work_item_pb';
import { parseTimeline, TIMELINE_NOTE_PATH, type TimelineEntry } from './my-work-timeline';

/** The My Work virtual workspace, as a WorkItemService repo id and notes root id. */
export const MY_WORK_REPO_ID = 'my_work';

export interface MyWorkTaskShape {
    id: string;
    text: string;
    checked: boolean;
    person?: string;
    addedAt?: string;
    due?: string;
    tags?: string[];
    sourceUrl?: string;
}

export interface MyWorkTimelineShape {
    entries: TimelineEntry[];
    total: number;
    notePath: string;
}

/** A work item from repo `my_work` back in the REST task shape. */
export function myWorkTaskOf(w: WorkItem): MyWorkTaskShape {
    return {
        id: w.id,
        text: w.title,
        checked: w.status === WorkItemStatus.DONE,
        ...(w.person ? { person: w.person } : {}),
        ...(w.createdAt ? { addedAt: timestampDate(w.createdAt).toISOString().slice(0, 10) } : {}),
        ...(w.due ? { due: w.due } : {}),
        ...(w.tags.length ? { tags: [...w.tags] } : {}),
        ...(w.externalUrl ? { sourceUrl: w.externalUrl } : {}),
    };
}

export function createMyWorkFacade(workItems: Client<typeof WorkItemService>, files: Client<typeof FileService>) {
    const repoId = MY_WORK_REPO_ID;
    const update = (workItem: MessageInitShape<typeof WorkItemSchema>, paths: string[]) =>
        workItems.updateWorkItem({ repoId, workItem, updateMask: { paths } });

    return {
        async getTasks(): Promise<{ actionItems: MyWorkTaskShape[]; followUps: MyWorkTaskShape[] }> {
            const items: WorkItem[] = [];
            let pageToken = '';
            do {
                const page = await workItems.listWorkItems({ repoId, pageSize: 200, pageToken });
                items.push(...page.workItems);
                pageToken = page.nextPageToken;
            } while (pageToken);
            const tasks = items.map(myWorkTaskOf);
            return { actionItems: tasks.filter(t => !t.person), followUps: tasks.filter(t => !!t.person) };
        },

        async patchTask(id: string, patch: { checked?: boolean; text?: string; due?: string | null }): Promise<{ ok: true }> {
            const paths: string[] = [];
            const item: { id: string; status?: WorkItemStatus; title?: string; due?: string } = { id };
            if (patch.checked !== undefined) { paths.push('status'); item.status = patch.checked ? WorkItemStatus.DONE : WorkItemStatus.CREATED; }
            if (patch.text !== undefined) { paths.push('title'); item.title = patch.text; }
            if (patch.due !== undefined) { paths.push('due'); item.due = patch.due ?? ''; }
            if (paths.length) {await update(item, paths);}
            return { ok: true };
        },

        async addTask(input: { list: 'action' | 'followup'; text: string; person?: string }): Promise<{ id: string }> {
            if (input.list === 'followup' && !input.person?.trim()) {
                throw new ConnectError('person is required for follow-up items', Code.InvalidArgument);
            }
            const res = await workItems.createWorkItem({ repoId, title: input.text, person: input.list === 'followup' ? input.person : '' });
            return { id: res.workItem?.id ?? '' };
        },

        async archiveTasks(): Promise<{ archived: number }> {
            const res = await update({ id: '', archived: true }, ['archived']);
            return { archived: res.archivedCount };
        },

        /** The newest timeline entries; a missing note is the normal empty case. */
        async getTimeline(): Promise<MyWorkTimelineShape> {
            let content = '';
            try {
                content = (await files.getFile({ root: { kind: RootKind.NOTES, id: repoId, name: '' }, path: TIMELINE_NOTE_PATH })).content;
            } catch (error) {
                if (!(error instanceof ConnectError && error.code === Code.NotFound)) {throw error;}
            }
            const { entries, total } = parseTimeline(content);
            return { entries, total, notePath: TIMELINE_NOTE_PATH };
        },
    };
}
