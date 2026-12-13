import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type ConnectRouter, type ServiceImpl } from '@connectrpc/connect';
import {
    ScheduleRunSchema, ScheduleRunStatus, ScheduleSchema, ScheduleService,
    type Schedule, type ScheduleRun,
} from '@plusplusoneplusplus/coc-api';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { isRepoGroupWorkspaceId, resolveRepoGroupMembers } from '../workspaces/repo-group-workspace';

export interface ScheduleServiceDeps {
    dataDir: string;
    store: Pick<ProcessStore, 'getWorkspaces'>;
    /** This server's own REST base URL; reads and writes go through its schedule routes. */
    getLocalBaseUrl: () => string;
}

/** The fields of the REST schedule and run records this service reads. */
interface ScheduleJson {
    id: string;
    name: string;
    target: string;
    cron: string | null;
    cronDescription: string | null;
    status: 'active' | 'paused' | 'stopped';
    isRunning: boolean;
    nextRun: string | null;
}

interface RunJson {
    status: 'running' | 'completed' | 'failed' | 'missed';
    startedAt: string;
    completedAt?: string;
    error?: string;
    processId?: string;
}

export function encodeScheduleId(workspaceId: string, scheduleId: string): string {
    return Buffer.from(JSON.stringify([workspaceId, scheduleId])).toString('base64url');
}

export function decodeScheduleId(id: string): { workspaceId: string; scheduleId: string } {
    try {
        const [workspaceId, scheduleId] = JSON.parse(Buffer.from(id, 'base64url').toString()) as unknown[];
        if (typeof workspaceId === 'string' && typeof scheduleId === 'string' && workspaceId && scheduleId) {
            return { workspaceId, scheduleId };
        }
    } catch { /* fall through */ }
    throw new ConnectError(`schedule ${id} not found`, Code.NotFound);
}

async function rest<T>(baseUrl: string, pathname: string, method = 'GET', body?: unknown): Promise<T> {
    const res = await fetch(`${baseUrl}${pathname}`, {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: unknown;
    try { json = text ? JSON.parse(text) : {}; } catch { json = { error: text }; }
    if (!res.ok) {
        const message = (json as { error?: string }).error || `HTTP ${res.status}`;
        const code = res.status === 404 ? Code.NotFound : res.status === 400 ? Code.InvalidArgument : Code.Internal;
        throw new ConnectError(message, code);
    }
    return json as T;
}

const ts = (value: string | null | undefined) => {
    const date = value ? new Date(value) : undefined;
    return date && Number.isFinite(date.getTime()) ? timestampFromDate(date) : undefined;
};

const RUN_STATUS: Record<RunJson['status'], ScheduleRunStatus> = {
    running: ScheduleRunStatus.RUNNING,
    completed: ScheduleRunStatus.SUCCEEDED,
    failed: ScheduleRunStatus.FAILED,
    missed: ScheduleRunStatus.MISSED,
};

function toRun(run: RunJson): ScheduleRun {
    return create(ScheduleRunSchema, {
        status: RUN_STATUS[run.status] ?? ScheduleRunStatus.UNSPECIFIED,
        startedAt: ts(run.startedAt),
        finishedAt: ts(run.completedAt),
        chatId: run.processId ?? '',
        error: run.error ?? '',
    });
}

/**
 * ScheduleService over the per-workspace schedule routes. A project's
 * schedules are its group workspace's and its member repos'.
 */
export function registerScheduleService(router: ConnectRouter, deps: ScheduleServiceDeps): void {
    const base = () => deps.getLocalBaseUrl().replace(/\/+$/, '');
    const path = (workspaceId: string, scheduleId?: string) =>
        `/api/workspaces/${encodeURIComponent(workspaceId)}/schedules${scheduleId ? `/${encodeURIComponent(scheduleId)}` : ''}`;

    async function toSchedule(workspaceId: string, s: ScheduleJson, projectId: string): Promise<Schedule> {
        const history = await rest<{ history: RunJson[] }>(base(), `${path(workspaceId, s.id)}/history`).catch(() => ({ history: [] }));
        const last = history.history[0];
        return create(ScheduleSchema, {
            id: encodeScheduleId(workspaceId, s.id),
            title: s.name,
            cron: s.cron ?? '',
            cronText: s.cronDescription ?? '',
            nextRunAt: ts(s.nextRun),
            projectId: projectId || (isRepoGroupWorkspaceId(workspaceId) ? workspaceId : ''),
            repoId: isRepoGroupWorkspaceId(workspaceId) ? '' : workspaceId,
            enabled: s.status === 'active',
            running: s.isRunning,
            lastRun: last ? toRun(last) : undefined,
            target: s.target,
        });
    }

    async function read(workspaceId: string, scheduleId: string): Promise<Schedule> {
        const { schedules } = await rest<{ schedules: ScheduleJson[] }>(base(), path(workspaceId));
        const found = schedules.find(s => s.id === scheduleId);
        if (!found) {throw new ConnectError(`schedule ${scheduleId} not found`, Code.NotFound);}
        return toSchedule(workspaceId, found, '');
    }

    const impl: ServiceImpl<typeof ScheduleService> = {
        async listSchedules(req) {
            let workspaceIds: string[];
            if (req.projectId) {
                const members = await resolveRepoGroupMembers(deps.dataDir, deps.store, req.projectId);
                workspaceIds = [req.projectId, ...members.map(m => m.workspaceId)];
            } else {
                workspaceIds = (await deps.store.getWorkspaces()).map(w => w.id);
            }
            const lists = await Promise.all([...new Set(workspaceIds)].map(async workspaceId => {
                const { schedules } = await rest<{ schedules: ScheduleJson[] }>(base(), path(workspaceId)).catch(() => ({ schedules: [] as ScheduleJson[] }));
                return Promise.all(schedules.map(s => toSchedule(workspaceId, s, req.projectId)));
            }));
            return { schedules: lists.flat() };
        },

        async updateSchedule(req) {
            const { workspaceId, scheduleId } = decodeScheduleId(req.id);
            await rest(base(), path(workspaceId, scheduleId), 'PATCH', { status: req.enabled ? 'active' : 'paused' });
            return { schedule: await read(workspaceId, scheduleId) };
        },

        async runSchedule(req) {
            const { workspaceId, scheduleId } = decodeScheduleId(req.id);
            const { run } = await rest<{ run: RunJson }>(base(), `${path(workspaceId, scheduleId)}/run`, 'POST', {});
            return { schedule: await read(workspaceId, scheduleId), run: toRun(run) };
        },
    };
    router.service(ScheduleService, impl);
}
