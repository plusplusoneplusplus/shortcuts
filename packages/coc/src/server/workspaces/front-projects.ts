/**
 * What this server does when `coc-server` changed a project or a repo
 * (`project-changed`, `project-pins-changed`, `project-order-changed` and
 * `repo-changed` in `front-events.ts`): the same hooks run as after a change
 * made here. `project-rules` answers what only
 * this process knows before a change.
 */

import { EnvironmentStore } from '../environments/environment-store';
import { gitInfoCache } from '../git/git-info-cache';
import { disposeLanguageServersForWorkspace } from '../language-servers/active';
import type { FrontEventHandlers, FrontQueryHandlers } from '../front-events';
import type { ProjectServiceDeps } from '../rpc/project-service';

type ChangeAction = 'added' | 'updated' | 'removed';

export function createFrontProjectEvents(deps: ProjectServiceDeps): Pick<FrontEventHandlers, 'project-changed' | 'project-pins-changed' | 'project-order-changed' | 'repo-changed'> {
    return {
        async 'project-changed'({ projectId, action }) {
            if (action === 'added') {
                const workspace = (await deps.store.getWorkspaces()).find(w => w.id === projectId);
                if (!workspace) {throw new Error(`project ${projectId} is not registered`);}
                await deps.onProjectCreated?.(workspace);
            }
            deps.onProjectChanged?.(projectId, action as ChangeAction);
        },
        'project-pins-changed': ({ projectId }) => deps.onThreadPinsChanged?.(projectId),
        'project-order-changed': () => deps.onProjectsReordered?.(),
        async 'repo-changed'({ repoId, action }) {
            if (action === 'updated') {gitInfoCache.invalidate(repoId);}
            if (action === 'removed') {await disposeLanguageServersForWorkspace(repoId);}
            deps.onRepoChanged?.(repoId, action as ChangeAction);
        },
    };
}

export function createProjectRulesQuery(deps: Pick<ProjectServiceDeps, 'dataDir' | 'exclusiveWriter' | 'remoteServers'>): FrontQueryHandlers['project-rules'] {
    return async ({ environmentId }) => typeof environmentId !== 'string' ? undefined : {
        exclusiveWriter: deps.exclusiveWriter?.() === true,
        serverIds: (deps.remoteServers?.list() ?? []).map(server => server.id),
        environmentKnown: !environmentId || !!(await new EnvironmentStore(deps.dataDir).get(environmentId)),
    };
}
