/**
 * My Work task lists and timeline over WorkItemService (repo id `my_work`)
 * and FileService (the timeline note), aimed at the same server (and through
 * the same fetch) as the `CocClient` the caller holds.
 *
 * `myWorkApi(client)` keeps the old REST client's method names and answers so
 * the Today tab keeps its result handling. Connect errors throw as plain
 * `Error`s with the server's message.
 */

import { ConnectError } from '@connectrpc/connect';
import { FileService, WorkItemService, createMyWorkFacade } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import type { AddMyWorkTaskInput, MyWorkTaskPatch, MyWorkTasks, MyWorkTimeline } from '@plusplusoneplusplus/coc-shared/coc';
import { targetOf } from './notesGit';
import { createRpcClient } from './rpc';

async function call<T>(work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } catch (error) {
        if (error instanceof ConnectError) {throw new Error(error.rawMessage || error.message);}
        throw error;
    }
}

export function myWorkApi(client: CocClient) {
    const target = targetOf(client);
    const myWork = createMyWorkFacade(createRpcClient(WorkItemService, target), createRpcClient(FileService, target));
    return {
        getTasks: (): Promise<MyWorkTasks> => call(() => myWork.getTasks()),
        patchTask: (id: string, patch: MyWorkTaskPatch): Promise<{ ok: true }> => call(() => myWork.patchTask(id, patch)),
        addTask: (input: AddMyWorkTaskInput): Promise<{ id: string }> => call(() => myWork.addTask(input)),
        archiveTasks: (): Promise<{ archived: number }> => call(() => myWork.archiveTasks()),
        getTimeline: (): Promise<MyWorkTimeline> => call(() => myWork.getTimeline()),
    };
}
