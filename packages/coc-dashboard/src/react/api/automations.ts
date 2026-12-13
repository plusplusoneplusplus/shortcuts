/**
 * Schedules over AutomationService, aimed at the same server (and through the
 * same fetch) as the clone-aware `CocClient` the caller holds, so a remote
 * clone's schedules are read and changed on that clone's server.
 *
 * `schedulesApi(client)` keeps the answers of the removed
 * `/api/workspaces/:id/schedules*` routes (REST-shaped schedules with their
 * raw ids, run records, `{ deleted: true }`), so components and their caches
 * keep their shapes. Move, refine, API-token and events stay on
 * `client.schedules`.
 */

import {
    AutomationService, createScheduleFacade,
} from '@plusplusoneplusplus/coc-api';
import type {
    CocClient, CreateScheduleRequest, Schedule, ScheduleRunRecord, UpdateScheduleRequest,
} from '@plusplusoneplusplus/coc-client';
import { createRpcClient } from './rpc';

export interface SchedulesApi {
    list(workspaceId: string): Promise<Schedule[]>;
    create(workspaceId: string, request: CreateScheduleRequest): Promise<{ schedule: Schedule }>;
    update(workspaceId: string, scheduleId: string, request: UpdateScheduleRequest): Promise<{ schedule: Schedule }>;
    enable(workspaceId: string, scheduleId: string): Promise<{ schedule: Schedule }>;
    disable(workspaceId: string, scheduleId: string): Promise<{ schedule: Schedule }>;
    delete(workspaceId: string, scheduleId: string): Promise<{ deleted: true }>;
    run(workspaceId: string, scheduleId: string, request?: { text?: string }): Promise<{ run: ScheduleRunRecord }>;
    history(workspaceId: string, scheduleId: string): Promise<ScheduleRunRecord[]>;
}

/** The RPC target behind a CocClient: its REST base and its fetch. */
function targetOf(client: Pick<CocClient, 'options'>): { apiBase: string; fetch?: (url: string, init?: RequestInit) => Promise<Response> } {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch };
}

export function schedulesApi(client: Pick<CocClient, 'options'>): SchedulesApi {
    return createScheduleFacade(createRpcClient(AutomationService, targetOf(client))) as SchedulesApi;
}
