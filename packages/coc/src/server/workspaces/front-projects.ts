/**
 * What this server does when `coc-server` changed a project or a repo: the same
 * hooks run as after a change made here. The queries answer what only this
 * process knows.
 */

import { toJson, type JsonValue } from '@bufbuild/protobuf';
import { RepoGitSchema } from '@plusplusoneplusplus/coc-api';
import type { FrontRegistration } from '../front-events';
import { gitInfoCache } from '../git/git-info-cache';
import { disposeLanguageServersForWorkspace } from '../language-servers/active';
import type { ProjectServiceDeps } from '../rpc/project-service';
import { readRepoGitSummaries } from './repo-git-summary';

export type ProjectFrontDeps = Pick<ProjectServiceDeps,
    'changes' | 'gitInfo' | 'store' | 'exclusiveWriter' | 'remoteServers' | 'onProjectCreated' | 'onProjectChanged' | 'onThreadPinsChanged' | 'onProjectsReordered' | 'onRepoChanged'>;

type ChangeAction = 'added' | 'updated' | 'removed';

export function projectFrontRegistration(deps: ProjectFrontDeps): FrontRegistration {
    return {
        events: {
            /** The front changed chat folders, chat groups, the pin order or what was read. */
            'chat-list-changed': { fields: [], handle: () => deps.changes?.notify('chats', 'projects') },
            /** The front created, changed or deleted a project; `action` is `added`, `updated` or `removed`. */
            'project-changed': {
                fields: ['projectId', 'action'],
                handle: async ({ projectId, action }) => {
                    if (action === 'added') {
                        const workspace = (await deps.store.getWorkspaces()).find(w => w.id === projectId);
                        if (!workspace) {throw new Error(`project ${projectId} is not registered`);}
                        await deps.onProjectCreated?.(workspace);
                    }
                    deps.onProjectChanged?.(projectId, action as ChangeAction);
                },
            },
            /** The front pinned or unpinned a project's threads. */
            'project-pins-changed': { fields: ['projectId'], handle: ({ projectId }) => deps.onThreadPinsChanged?.(projectId) },
            /** The front changed the order of the projects. */
            'project-order-changed': { fields: [], handle: () => deps.onProjectsReordered?.() },
            /** The front registered, changed or forgot a repo; `action` as for projects. */
            'repo-changed': {
                fields: ['repoId', 'action'],
                handle: async ({ repoId, action }) => {
                    if (action === 'updated') {gitInfoCache.invalidate(repoId);}
                    if (action === 'removed') {await disposeLanguageServersForWorkspace(repoId);}
                    deps.onRepoChanged?.(repoId, action as ChangeAction);
                },
            },
        },
        queries: {
            /** The git status of the repos `ids`, by id, for a repo list. */
            'repo-git-status': async ({ ids, refresh, trigger }) => {
                if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) {return undefined;}
                const read = await readRepoGitSummaries(ids, { refresh: refresh === true, trigger: String(trigger), cache: deps.gitInfo });
                return Object.fromEntries([...read].map(([id, git]): [string, JsonValue] => [id, toJson(RepoGitSchema, git)]));
            },
            /** What a project change is checked against. */
            'project-rules': async () => ({
                exclusiveWriter: deps.exclusiveWriter?.() === true,
                serverIds: (deps.remoteServers?.list() ?? []).map(server => server.id),
            }),
        },
    };
}
