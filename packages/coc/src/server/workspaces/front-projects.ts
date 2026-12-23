/**
 * What this server does when `coc-server` changed a project: the same hooks run
 * as after a change made here. The `project-rules` query answers what only this
 * process knows before a change.
 */

import { EnvironmentStore } from '../environments/environment-store';
import type { FrontRegistration } from '../front-events';
import type { ProjectServiceDeps } from '../rpc/project-service';

export type ProjectFrontDeps = Pick<ProjectServiceDeps,
    'dataDir' | 'store' | 'exclusiveWriter' | 'remoteServers' | 'onProjectCreated' | 'onProjectChanged' | 'onThreadPinsChanged' | 'onProjectsReordered'>;

export function projectFrontRegistration(deps: ProjectFrontDeps): FrontRegistration {
    return {
        events: {
            /** The front created, changed or deleted a project; `action` is `added`, `updated` or `removed`. */
            'project-changed': {
                fields: ['projectId', 'action'],
                handle: async ({ projectId, action }) => {
                    if (action === 'added') {
                        const workspace = (await deps.store.getWorkspaces()).find(w => w.id === projectId);
                        if (!workspace) {throw new Error(`project ${projectId} is not registered`);}
                        await deps.onProjectCreated?.(workspace);
                    }
                    deps.onProjectChanged?.(projectId, action as 'added' | 'updated' | 'removed');
                },
            },
            /** The front pinned or unpinned a project's threads. */
            'project-pins-changed': { fields: ['projectId'], handle: ({ projectId }) => deps.onThreadPinsChanged?.(projectId) },
            /** The front changed the order of the projects. */
            'project-order-changed': { fields: [], handle: () => deps.onProjectsReordered?.() },
        },
        queries: {
            /** What a project change is checked against. */
            'project-rules': async ({ environmentId }) => typeof environmentId !== 'string' ? undefined : {
                exclusiveWriter: deps.exclusiveWriter?.() === true,
                serverIds: (deps.remoteServers?.list() ?? []).map(server => server.id),
                environmentKnown: !environmentId || !!(await new EnvironmentStore(deps.dataDir).get(environmentId)),
            },
        },
    };
}
