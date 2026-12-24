/**
 * What coc-server's AutomationService needs from this server beside the
 * schedule files (the `schedule-context` query, see `front-events.ts`), and
 * the `schedule-changed` event it sends after a write: which
 * workspaces a request covers and their folders, which schedules run now,
 * their latest runs, and the time zone crons are read in.
 * coc-server asks only while this server starts the schedules.
 */
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { FrontRegistration } from '../front-events';
import { serverTimeZone } from '../rpc/server-service';
import { resolveRepoGroupMembers } from '../workspaces/repo-group-workspace';
import type { ScheduleManager } from './schedule-manager';
import type { ScheduleRunRecord } from './schedule-manager-types';

interface WorkspaceContext {
    id: string;
    rootPath?: string;
    /** Schedules with a run in progress. */
    running: string[];
    /** The latest run by schedule. */
    lastRuns: Record<string, ScheduleRunRecord>;
}

export interface ScheduleContextDeps {
    dataDir: string;
    store: ProcessStore;
    manager: Pick<ScheduleManager, 'getSchedules' | 'getWorkspacePath' | 'registerWorkspacePath' | 'isRunning' | 'getRunHistory' | 'refreshSchedule'>;
}

/** The workspaces of a ListAutomations scope: a project and its repos, one repo, or all. */
export async function automationWorkspaceIds(
    { dataDir, store }: Pick<ScheduleContextDeps, 'dataDir'> & { store: Pick<ProcessStore, 'getWorkspaces'> },
    scope: { projectId: string; repoId: string; projectOnly: boolean },
): Promise<string[]> {
    if (scope.projectId) {
        const members = scope.projectOnly ? [] : await resolveRepoGroupMembers(dataDir, store as ProcessStore, scope.projectId);
        return [...new Set([scope.projectId, ...members.map(m => m.workspaceId)])];
    }
    return scope.repoId ? [scope.repoId] : (await store.getWorkspaces()).map(w => w.id);
}

export function scheduleFrontRegistration(deps: ScheduleContextDeps): FrontRegistration {
    return {
        events: {
            /** The front added, changed or deleted a schedule. */
            'schedule-changed': {
                fields: ['workspaceId', 'scheduleId'],
                handle: ({ workspaceId, scheduleId }) => deps.manager.refreshSchedule(workspaceId, scheduleId),
            },
        },
        queries: {
            /** Schedules' runs, folders and project members. */
            'schedule-context': createScheduleContextQuery(deps),
        },
    };
}

function createScheduleContextQuery(deps: ScheduleContextDeps): (body: Record<string, unknown>) => Promise<object | undefined> {
    const { manager } = deps;
    return async ({ projectId = '', repoId = '', projectOnly = false, skipLastRun = false }) => {
        if (typeof projectId !== 'string' || typeof repoId !== 'string') {return undefined;}
        const ids = await automationWorkspaceIds(deps, { projectId, repoId, projectOnly: projectOnly === true });
        const roots = new Map((await deps.store.getWorkspaces()).map(w => [w.id, w.rootPath]));
        const workspaces = await Promise.all(ids.map(async (id): Promise<WorkspaceContext> => {
            const root = roots.get(id);
            // From here on the folder's watcher keeps this server's schedules up to date.
            if (root && manager.getWorkspacePath(id) !== root) {await manager.registerWorkspacePath(id, root);}
            const schedules = manager.getSchedules(id).map(s => s.id);
            const lastRuns = skipLastRun === true ? [] : schedules.flatMap(s => {
                const run = manager.getRunHistory(id, s)[0];
                return run ? [[s, run] as const] : [];
            });
            return {
                id,
                rootPath: manager.getWorkspacePath(id),
                running: schedules.filter(s => manager.isRunning(s, id)),
                lastRuns: Object.fromEntries(lastRuns),
            };
        }));
        return { timeZone: serverTimeZone(), workspaces };
    };
}
