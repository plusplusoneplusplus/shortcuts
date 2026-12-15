/**
 * My Work's data over the generated clients: its tasks are WorkItemService
 * work items of repo `my_work` (a follow-up has a `person`), and its timeline
 * is a note read through FileService. Shared by the Today tab's hook and the
 * "What changed" strip.
 */
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import { FileService, RootKind, WorkItemService, WorkItemStatus, type WorkItem } from '@plusplusoneplusplus/coc-api';
import { createRpcClient, rpcTargetForBaseUrl } from '../../api/rpc';
import { parseTimeline, TIMELINE_NOTE_PATH, type ParsedTimeline } from './timeline';

/** The My Work virtual workspace, as a WorkItemService repo id and notes root id. */
export const MY_WORK_REPO_ID = 'my_work';

/** WorkItemService and FileService on this page's server. */
export function myWorkRpc() {
    const target = rpcTargetForBaseUrl(undefined);
    return { workItems: createRpcClient(WorkItemService, target), files: createRpcClient(FileService, target) };
}

/** A task is checked once its work item is done. */
export function isDone(item: WorkItem): boolean {
    return item.status === WorkItemStatus.DONE;
}

/** The day a task was added (`YYYY-MM-DD`), from the work item's creation time. */
export function addedDay(item: WorkItem): string | undefined {
    return item.createdAt ? timestampDate(item.createdAt).toISOString().slice(0, 10) : undefined;
}

/** Every My Work task, split into action items and follow-ups (those with a person). */
export async function listMyWorkItems(): Promise<{ actionItems: WorkItem[]; followUps: WorkItem[] }> {
    const { workItems } = myWorkRpc();
    const items: WorkItem[] = [];
    let pageToken = '';
    do {
        const page = await workItems.listWorkItems({ repoId: MY_WORK_REPO_ID, pageSize: 200, pageToken });
        items.push(...page.workItems);
        pageToken = page.nextPageToken;
    } while (pageToken);
    return { actionItems: items.filter(w => !w.person), followUps: items.filter(w => !!w.person) };
}

/** Write some of a task's fields: done, title or due (empty clears it). */
export async function updateMyWorkItem(id: string, patch: { done?: boolean; title?: string; due?: string | null }): Promise<void> {
    const paths: string[] = [];
    const workItem: { id: string; status?: WorkItemStatus; title?: string; due?: string } = { id };
    if (patch.done !== undefined) { paths.push('status'); workItem.status = patch.done ? WorkItemStatus.DONE : WorkItemStatus.CREATED; }
    if (patch.title !== undefined) { paths.push('title'); workItem.title = patch.title; }
    if (patch.due !== undefined) { paths.push('due'); workItem.due = patch.due ?? ''; }
    if (paths.length) {await myWorkRpc().workItems.updateWorkItem({ repoId: MY_WORK_REPO_ID, workItem, updateMask: { paths } });}
}

/** Add an action item. */
export async function createMyWorkItem(title: string): Promise<void> {
    await myWorkRpc().workItems.createWorkItem({ repoId: MY_WORK_REPO_ID, title });
}

/** Archive every done task; answers how many. */
export async function archiveDoneMyWorkItems(): Promise<number> {
    const res = await myWorkRpc().workItems.updateWorkItem({ repoId: MY_WORK_REPO_ID, workItem: { id: '', archived: true }, updateMask: { paths: ['archived'] } });
    return res.archivedCount;
}

/** The newest timeline entries; a missing note is the normal empty case. */
export async function readMyWorkTimeline(): Promise<ParsedTimeline & { notePath: string }> {
    let content = '';
    try {
        content = (await myWorkRpc().files.getFile({ root: { kind: RootKind.NOTES, id: MY_WORK_REPO_ID, name: '' }, path: TIMELINE_NOTE_PATH })).content;
    } catch (error) {
        if (!(error instanceof ConnectError && error.code === Code.NotFound)) {throw error;}
    }
    return { ...parseTimeline(content), notePath: TIMELINE_NOTE_PATH };
}
