/**
 * What this server does when `coc-server` changed a project or a repo: the same
 * hooks run as after a change made here. The queries answer what only this
 * process knows.
 */

import { toJson, type JsonValue } from '@bufbuild/protobuf';
import { RepoGitSchema } from '@plusplusoneplusplus/coc-api';
import { projectUsageWithTimes } from '@plusplusoneplusplus/coc-native';
import type { FrontRegistration } from '../front-events';
import { invalidateGitStatus } from '../git/repo-git-status';
import { disposeLanguageServersForWorkspace } from '../language-servers/active';
import type { ProjectServiceDeps } from '../rpc/project-service';
import { readRepoGitSummaries } from './repo-git-summary';

export type ProjectFrontDeps = Pick<ProjectServiceDeps,
    'activeRepos' | 'changes' | 'gitInfo' | 'store' | 'exclusiveWriter' | 'remoteServers' | 'usage' | 'pause' | 'notifier' | 'onProjectCreated' | 'onProjectChanged' | 'onThreadPinsChanged' | 'onProjectsReordered' | 'onRepoChanged'>;

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string');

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
                    // The store has it already. Watchers, the queue and the file indexes
                    // follow repos by what this process asks of its store, so ask the same again.
                    const repo = (await deps.store.getWorkspaces()).find(w => w.id === repoId);
                    if (action === 'added' && repo) {await deps.store.registerWorkspace(repo);}
                    if (action === 'updated') {
                        invalidateGitStatus(repoId);
                        await deps.store.updateWorkspace(repoId, {});
                    }
                    if (action === 'removed') {
                        if (!repo) {await deps.store.removeWorkspace(repoId);}
                        await disposeLanguageServersForWorkspace(repoId);
                    }
                    deps.onRepoChanged?.(repoId, action as ChangeAction);
                },
            },
            /** The open pages show other repos than before; `repoIds` is a JSON list. */
            'open-repos-changed': { fields: ['repoIds'], handle: ({ repoIds }) => deps.activeRepos?.setFromFront(JSON.parse(repoIds) as string[]) },
        },
        queries: {
            /** The threads a project's usage counts, with the answers of the other servers they run on. */
            'project-usage-threads': async ({ projectId, days }) => {
                if (typeof projectId !== 'string' || typeof days !== 'number' || !deps.usage) {return undefined;}
                const { local, servers } = await deps.usage.threads(projectId, days);
                return { local, servers: servers.map(server => ({ ...server, usage: server.usage && projectUsageWithTimes(server.usage) })) };
            },
            /** The pull requests of each chat, as last read. */
            'chat-pull-request-states': async ({ chatIds }) => isStrings(chatIds) ? deps.usage?.pullRequests(chatIds) : undefined,
            /** The git status of the repos `ids`, by id, for a repo list. */
            'repo-git-status': async ({ ids, refresh, trigger }) => {
                if (!isStrings(ids)) {return undefined;}
                const read = await readRepoGitSummaries(ids, { refresh: refresh === true, trigger: String(trigger), cache: deps.gitInfo });
                return Object.fromEntries([...read].map(([id, git]): [string, JsonValue] => [id, toJson(RepoGitSchema, git)]));
            },
            /** What a project change is checked against. */
            'project-rules': async () => ({
                exclusiveWriter: deps.exclusiveWriter?.() === true,
                serverIds: (deps.remoteServers?.list() ?? []).map(server => server.id),
            }),
            ...deps.pause?.front?.queries,
        },
        streams: { ...deps.pause?.front?.streams, ...deps.notifier?.front.streams },
    };
}
